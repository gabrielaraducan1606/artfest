// backend/src/services/artfestFairPosService.js
//
// Târgul Artfest - POS intern (MVP): scanare -> coș -> CASH / CARD ->
// vânzare atomică -> stoc (SOLD) -> comision -> net vendor.
//
// Retururile clienților: services/artfestFairSaleReturnService.js.
// NU conține: casă de marcat / bon fiscal / factură,
// decont, terminal POS extern. receiptReference (ex. TA26-000123) e o
// referință INTERNĂ, nu bon fiscal.
//
// Toate sumele în bani întregi (RON × 100). Prețul, reducerea, comisionul și
// netul vendorului se calculează EXCLUSIV pe server (clientul trimite doar
// inventoryItemId + quantity + metoda de plată).
//
// Formule (schema POS, D8 a):
//   lineListCents        = listUnitPriceCents × quantity           (listUnit = priceSnapshotCents)
//   lineDiscountCents    = PERCENT: round_half_up(lineList × percentBps / 10000)
//                          FIXED_AMOUNT (per bucată): min(amountCents × quantity, lineList)
//   lineGrossCents       = lineList − lineDiscount
//   effectiveUnitPrice   = floor(lineGross / quantity)
//   commissionCents      = round_half_up(lineGross × commissionBps / 10000)
//   commissionOnList     = round_half_up(lineList × commissionBps / 10000)
//   VENDOR:  artfestFunded = 0;  vendorNet = lineGross − commission
//   ARTFEST: vendorNet = lineList − commissionOnList (vendor neutru);
//            artfestFunded = max(0, (lineList − commissionOnList) − (lineGross − commission))
//
// Reducerea procentuală introdusă la casă (bon / produs, EXCLUSIV Artfest; applyManualDiscounts):
//   peste calculul de bază de mai sus: D = round_half_up(bază × bps / 10000) (bonul: pe subtotalul
//   eligibil, împărțit pe linii cu cel mai mare rest); vânzătorul = suma de bază; Artfest = comision
//   de bază − D (≥ 0 => commissionCents, < 0 => artfestFundedDiscountCents = cost Artfest, cu
//   confirmare explicită la încasare). Fără cumul cu reducerile / prețurile reduse existente.
//
// Lock-uri (aceeași ordine ca recepția / returul): târgul (POS), apoi liniile
// de inventar sortate; liniile și înscrierile se recitesc după lock.

import crypto from "node:crypto";
import { prisma } from "../db.js";
import { FairError, ensureFair } from "./artfestFairService.js";
import { formatFairBarcode } from "./artfestFairInventoryService.js";
import { canReceiveLine, cleanText, lockLine, normalizeScannedBarcode, requireIdempotencyKey } from "./artfestFairReceptionService.js";
import { notifyVendorsDailySales } from "./artfestFairNotifications.js";
import { isManualFairItem } from "../lib/artfestFairManualItem.js";
import {
  FINAL_PRICE_MESSAGES,
  PRICING_MODELS,
  fairSalePriceCents,
  finalPriceIssues,
  isFairPriceModel,
  parseCents,
} from "../lib/artfestFairPricing.js";
import { distinctIds, isArtfestOwned, lineCommissionBps, ownerName } from "../lib/artfestFairOwner.js";
import { accessoryItems, minUnitVendorNetCents } from "../lib/artfestFairAccessories.js";
import { loadReservationHolds } from "../lib/fairReservationHolds.js";
import { ARTFEST_MARKUP_BPS, FINANCE_RULES, fairLineSplit, legacyCommissionRuleActive, proposedFinalPriceCents, suggestedFinalPriceCents } from "../lib/artfestFairPricing.js";

const BARCODE_RE = /^AF[2-9ABCDEFGHJKMNPQRSTVWX]{8}$/;
const MAX_LINES = 100;
const MAX_QTY = 1000;
const TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 };
export const POS_PAYMENT_METHODS = Object.freeze(["CASH", "CARD"]);

export const SALE_BLOCK_MESSAGES = Object.freeze({
  sales_closed: "Vânzările la târg nu sunt deschise.",
  other_fair: "Produsul nu aparține târgului activ.",
  registration_inactive: "Participarea vendorului nu mai este activă.",
  not_received: "Produsul nu a fost recepționat (nu este în stocul târgului).",
  sale_blocked: "Produs blocat de la vânzare.",
  product_missing: "Produsul nu mai există pe Artfest.",
  product_not_approved: "Produsul nu mai este aprobat pe Artfest (moderare).",
  product_inactive: "Produsul nu mai este activ pe Artfest.",
  product_hidden: "Produsul este ascuns pe Artfest.",
  product_quote_only: "Produsul este doar la cerere de ofertă pe Artfest.",
  label_outdated: "Prețul de pe etichetă nu mai corespunde.",
  insufficient_stock: "Stoc insuficient.",
  ...FINAL_PRICE_MESSAGES,
  // prețul efectiv introdus în POS (toate înscrierile aprobate)
  label_blank_price: "Eticheta nu are preț tipărit: introdu prețul efectiv scris pe etichetă.",
  price_above_label_unconfirmed: "Prețul introdus este mai mare decât prețul de pe etichetă: confirmă-l explicit.",
  // „Ambalare și accesorii”: suma vânzătorului nu poate fi negativă
  price_below_accessories: "Prețul efectiv nu acoperă ambalajele / accesoriile Artfest. Mărește prețul.",
  accessories_exceed_vendor_net:
    "Accesoriile depășesc suma vânzătorului după comision: vânzătorul ar primi o sumă negativă. Mărește prețul efectiv sau modifică accesoriile.",
  // reducerea procentuală introdusă la casă (Artfest)
  discount_not_cumulative:
    "Produsul are deja o reducere sau un preț redus: reducerile nu se cumulează. Elimină reducerea procentuală a produsului sau prețul introdus.",
  manual_discount_unit_split: "Reducerea ar împărți suma vânzătorului negativ pe o bucată. Modifică procentul sau cantitatea.",
  // cantitățile rezervate online (catalogul /cadou) pentru alți clienți
  reserved_online:
    "Cantitatea cerută include bucăți rezervate online pentru alt client. Vinde doar bucățile nerezervate, finalizează din rezervare sau eliberează explicit rezervarea.",
});

/** Mesajul pentru bucățile rezervate online, cu rezervările care le țin. */
export function reservedOnlineMessage(hold) {
  const refs = (hold?.reservations || []).map((r) => `${r.reference} (${r.quantity} buc.)`).join(", ");
  return refs ? `${SALE_BLOCK_MESSAGES.reserved_online} Rezervări: ${refs}.` : SALE_BLOCK_MESSAGES.reserved_online;
}

/**
 * Bucățile rezervate online pentru alți clienți nu se vând direct la casă: cantitatea cerută trebuie să
 * încapă în stocul fizic − retururi în pregătire − rezervat. „Stoc insuficient” are prioritate.
 */
function reservedBlocks({ line, quantity, heldQty = 0, hold = null }) {
  const reservedQty = hold?.qty || 0;
  if (!reservedQty || line.status !== "RECEIVED") return false;
  const sellableQty = Math.max(0, (line.availableQty || 0) - heldQty);
  if (sellableQty < quantity) return false;
  return quantity > sellableQty - reservedQty;
}

// costul Artfest (reducere peste partea Artfest) se încasează doar cu confirmare explicită
export const ARTFEST_COST_UNCONFIRMED_MESSAGE =
  "Reducerea depășește partea Artfest din vânzare: Artfest suportă un cost suplimentar. Confirmă explicit costul înainte de încasare.";

/* ===================== Utilitare ===================== */

// round_half_up(a / b) pentru a >= 0, b > 0 (bani întregi)
export function roundHalfUpDiv(a, b) {
  return Math.floor((2 * a + b) / (2 * b));
}

async function lockFairPos(tx, fairId) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-pos:${fairId}`}))`;
}

export function receiptReferenceFor(saleNumber, date = new Date()) {
  const yy = String(date.getUTCFullYear()).slice(-2);
  return `TA${yy}-${String(saleNumber).padStart(6, "0")}`;
}

function parseCartLines(rawLines) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new FairError(400, "cart_empty", "Coșul este gol.");
  }
  if (rawLines.length > MAX_LINES) throw new FairError(400, "cart_too_large", "Prea multe produse într-o singură vânzare.");
  // același produs scanat de mai multe ori => o singură linie, cu cantitățile adunate
  const merged = new Map();
  for (const raw of rawLines) {
    const id = String(raw?.inventoryItemId || "").trim();
    const qty = Number(raw?.quantity);
    if (!id) throw new FairError(400, "invalid_line", "Linie de coș invalidă.");
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
      throw new FairError(400, "invalid_quantity", "Cantitate invalidă.", { fields: { [id]: "Introdu un număr întreg ≥ 1." } });
    }
    const pricing = parseLinePricing(raw, id);
    const prev = merged.get(id);
    if (prev && prev.pricingKey !== pricing.pricingKey) {
      throw new FairError(400, "conflicting_line_price", "Același produs apare în coș cu prețuri diferite.", {
        fields: { [id]: "Folosește un singur preț pentru produs." },
      });
    }
    merged.set(id, { ...pricing, quantity: (prev?.quantity || 0) + qty });
  }
  return [...merged.entries()]
    .map(([inventoryItemId, { pricingKey, ...rest }]) => {
      void pricingKey;
      return { inventoryItemId, ...rest };
    })
    .sort((a, b) => (a.inventoryItemId < b.inventoryItemId ? -1 : 1));
}

/*
 * Prețul efectiv introdus în POS (doar vânzarea curentă; orice înscriere aprobată):
 *   effectiveUnitPriceCents - prețul unitar încasat (≤ prețul final de pe etichetă).
 * Lipsă = prețul etichetei (cu reducerea automată, dacă există). Suma vendorului NU
 * se trimite: rezultă din aceeași regulă de comision (90% din prețul efectiv).
 */
function parseLinePricing(raw, id) {
  const has = (k) => raw?.[k] !== undefined && raw?.[k] !== null && raw?.[k] !== "";
  const out = { effectiveUnitPriceCents: null, aboveLabelConfirmed: false };
  if (has("effectiveUnitPriceCents")) {
    const v = parseCents(raw.effectiveUnitPriceCents);
    if (v === null || v < 1) {
      throw new FairError(400, "invalid_unit_price", "Preț unitar invalid.", { fields: { [id]: "Introdu un preț mai mare de 0." } });
    }
    out.effectiveUnitPriceCents = v;
  }
  // prețul peste etichetă se acceptă doar cu confirmare explicită (aboveLabelConfirmed: true)
  out.aboveLabelConfirmed = out.effectiveUnitPriceCents != null && raw?.aboveLabelConfirmed === true;
  // reducerea procentuală doar pe acest produs (Artfest); 0 / lipsă = fără
  out.discountBps = parseDiscountBps(raw?.discountBps, { [id]: "Reducerea trebuie să fie între 0 și 100%." });
  out.pricingKey = JSON.stringify([out.effectiveUnitPriceCents, out.aboveLabelConfirmed, out.discountBps]);
  return out;
}

/*
 * Reducerea procentuală introdusă la casă, în sutimi de procent (10% = 1000, 12,5% = 1250).
 * Întreg între 0 și 10000 (0-100%); 0 / lipsă = fără reducere (null). Altceva => 400.
 */
export const MAX_DISCOUNT_BPS = 10000;
export function parseDiscountBps(value, fields = { discountBps: "Reducerea trebuie să fie între 0 și 100%." }) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > MAX_DISCOUNT_BPS) {
    throw new FairError(400, "invalid_discount", "Reducerea trebuie să fie un procent între 0 și 100 (cel mult două zecimale).", { fields });
  }
  return n === 0 ? null : n;
}

// reducerea pe tot bonul + confirmarea costului suplimentar Artfest (doar la încasare)
function parseSaleDiscount(body = {}) {
  return {
    saleDiscountBps: parseDiscountBps(body.discountBps),
    artfestCostConfirmed: body.artfestCostConfirmed === true,
  };
}

const hasPriceEdit = (l) => l.effectiveUnitPriceCents != null;

// hash canonic al cererii (aceeași cheie + alt conținut => 409).
// Liniile fără preț editat / reducere păstrează forma veche [id, cantitate]; vânzările fără reducere
// păstrează exact hash-ul de dinainte.
export function requestHashFor(lines, paymentMethod, notes, discount = {}) {
  const payload = {
    lines: lines.map((l) => {
      const row = hasPriceEdit(l)
        ? [l.inventoryItemId, l.quantity, l.effectiveUnitPriceCents, Boolean(l.aboveLabelConfirmed)]
        : [l.inventoryItemId, l.quantity];
      return l.discountBps ? [...row, { discountBps: l.discountBps }] : row;
    }),
    paymentMethod,
    notes: notes || null,
  };
  if (discount.saleDiscountBps) payload.saleDiscountBps = discount.saleDiscountBps;
  if (discount.artfestCostConfirmed) payload.artfestCostConfirmed = true;
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/* ===================== Garda de vânzare ===================== */

/*
 * Eligibilitatea produsului pe Artfest (regulile publice ale târgului, cap. 4.4):
 * există, activ, vizibil, aprobat la moderare, nu doar la cerere de ofertă.
 * NU se verifică disponibilitatea online (availability / readyQty): un unicat
 * rezervat pentru târg (FORCED_UNAVAILABLE -> SOLD_OUT online) sau un stoc
 * transferat la târg (TRANSFERRED -> readyQty 0) rămâne vandabil la stand.
 */
export function productBlockReasons(product) {
  if (!product) return ["product_missing"];
  const reasons = [];
  if (product.moderationStatus !== "APPROVED") reasons.push("product_not_approved");
  if (product.isActive !== true) reasons.push("product_inactive");
  if (product.isHidden === true) reasons.push("product_hidden");
  if (product.orderMode === "QUOTE_ONLY") reasons.push("product_quote_only");
  return reasons;
}

/*
 * Toate condițiile trebuie îndeplinite; NU există override (etichetă, produs).
 * heldQty = bucăți rezervate în retururi către vendor încă în pregătire.
 */
export function saleBlockReasons({ fair, line, registrationStatus, pricingModel = PRICING_MODELS.COMMISSION, product, quantity = 1, heldQty = 0 }) {
  const reasons = [];
  if (!fair?.salesOpen) reasons.push("sales_closed");
  if (line.fairId !== fair?.id) reasons.push("other_fair");
  // produs Artfest (stoc propriu): fără înscriere; participanții: doar înscrierea APPROVED
  if (!isArtfestOwned(line) && registrationStatus !== "APPROVED") reasons.push("registration_inactive");
  if (line.status !== "RECEIVED") reasons.push("not_received");
  if (line.saleBlockedAt) reasons.push("sale_blocked");
  // produs manual: nu există în catalog, deci nu are stare de moderare / vizibilitate online
  if (!isManualFairItem(line)) reasons.push(...productBlockReasons(product));
  // FAIR_PRICE: prețul final lipsă (se rezolvă și prin prețul introdus la casă)
  reasons.push(...finalPriceIssues(line, pricingModel));
  // prețul de vânzare actual, pentru ORICE înscriere aprobată: prețul final salvat de Admin,
  // altfel prețul declarat. O etichetă cu alt preț / fără preț se vinde cu prețul introdus la casă.
  const expectedLabel = fairSalePriceCents(line);
  const label = !line.labelGeneratedAt
    ? "none"
    : line.labelPriceCents == null
      ? "blank"
      : line.labelPriceCents === expectedLabel
        ? "valid"
        : "outdated";
  // eticheta e OPȚIONALĂ: fără etichetă generată, produsul (găsit prin căutare sau cod) se vinde
  // la prețul de vânzare actual din sistem; eticheta doar identifică produsul la scanare
  if (label === "outdated") reasons.push("label_outdated");
  // etichetă FĂRĂ preț tipărit (cu cod AF): prețul efectiv se introduce obligatoriu la casă
  else if (label === "blank") reasons.push("label_blank_price");
  const sellableQty = Math.max(0, (line.availableQty || 0) - heldQty);
  if (line.status === "RECEIVED" && sellableQty < quantity) reasons.push("insufficient_stock");
  return reasons;
}

/* ===================== Reduceri + calcul ===================== */

/*
 * La Târg: întotdeauna Artfest 10% din prețul EFECTIV, vendorul 90%, inclusiv la reduceri.
 * O reducere marcată „finanțată de Artfest” (vendor neutru, D8) NU se mai aplică: ar reduce
 * comisionul sub 10% din prețul efectiv. Nu e transformată în reducere pe vendor (ar scădea
 * suma vendorilor pe regulamentul 1.x, cărora le-a fost promisă neutralitatea). Vânzările
 * istorice își păstrează valorile salvate. Promoțiile magazinului online nu sunt atinse.
 */
export const FAIR_DISCOUNT_FUNDING_ALLOWED = Object.freeze(["VENDOR"]);

function discountApplies(discount, line, now, { legacyArtfestFunding = false } = {}) {
  if (discount.status !== "ACTIVE" || discount.fairId !== line.fairId) return false;
  if (!legacyArtfestFunding && !FAIR_DISCOUNT_FUNDING_ALLOWED.includes(discount.fundingSource || "VENDOR")) return false;
  if (discount.startsAt && new Date(discount.startsAt) > now) return false;
  if (discount.endsAt && new Date(discount.endsAt) <= now) return false;
  if (discount.scope === "INVENTORY_ITEM") return discount.inventoryItemId === line.id;
  if (discount.scope === "VENDOR") return discount.vendorId === line.vendorId;
  return false;
}

function discountAmount(discount, listUnitPriceCents, quantity) {
  const lineList = listUnitPriceCents * quantity;
  if (!discount) return 0;
  // FIXED_AMOUNT = reducere per bucată, plafonată la valoarea liniei
  const raw =
    discount.type === "PERCENT"
      ? roundHalfUpDiv(lineList * discount.percentBps, 10000)
      : Math.min(discount.amountCents * quantity, lineList);
  return Math.max(0, Math.min(raw, lineList));
}

const time = (v) => (v ? new Date(v).getTime() : 0);

/*
 * D2: cel mult o reducere pe linie. Dacă sunt eligibile mai multe:
 *   1. INVENTORY_ITEM înaintea VENDOR;
 *   2. în același scope, cea mai mare reducere pentru client (pe linia dată);
 *   3. la egalitate: createdAt crescător, apoi id - același coș dă mereu același rezultat.
 */
export function pickDiscount(discounts, line, quantity, now = new Date(), options = {}) {
  const applicable = discounts.filter((d) => discountApplies(d, line, now, options));
  if (!applicable.length) return null;
  const rank = (d) => (d.scope === "INVENTORY_ITEM" ? 0 : 1);
  return [...applicable].sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    const unit = fairSalePriceCents(line);
    const diff = discountAmount(b, unit, quantity) - discountAmount(a, unit, quantity);
    if (diff !== 0) return diff;
    const created = time(a.createdAt) - time(b.createdAt);
    if (created !== 0) return created;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  })[0];
}

/*
 * accessoriesUnitCents = „Ambalare și accesorii” pe bucată (Artfest), reținute SUPLIMENTAR din
 * partea vânzătorului: accessoriesCents = unit × cantitate; comisionul rămâne pe prețul efectiv.
 *   vendorNet = lineGross − commission − accessoriesCents (+ compensația istorică D8)
 * Fără accesorii (0) calculul e identic cu cel de dinainte.
 */
export function computeLine({ listUnitPriceCents, quantity, commissionBps, discount = null, accessoriesUnitCents = 0, declaredUnitPriceCents = null, markupBps = ARTFEST_MARKUP_BPS }) {
  const lineListCents = listUnitPriceCents * quantity;
  const lineDiscountCents = discountAmount(discount, listUnitPriceCents, quantity);
  const lineGrossCents = lineListCents - lineDiscountCents;
  const effectiveUnitPriceCents = Math.floor(lineGrossCents / quantity);
  const commissionCents = roundHalfUpDiv(lineGrossCents * commissionBps, 10000);
  const commissionOnListCents = roundHalfUpDiv(lineListCents * commissionBps, 10000);
  const vendorNetAfterDiscount = lineGrossCents - commissionCents;

  let artfestFundedDiscountCents = 0;
  if (discount && lineDiscountCents > 0 && discount.fundingSource === "ARTFEST") {
    const vendorNetWithoutDiscount = lineListCents - commissionOnListCents;
    artfestFundedDiscountCents = Math.max(0, vendorNetWithoutDiscount - vendorNetAfterDiscount);
  }
  const accUnit = Number.isInteger(accessoriesUnitCents) && accessoriesUnitCents > 0 ? accessoriesUnitCents : 0;
  const accessoriesCents = accUnit * quantity;

  /*
   * Regula actuală pentru produsele participanților (fairLineSplit, două trepte, pe linie):
   *   încasat ≥ propus × q  (DECLARED_PLUS_MARKUP): vânzătorul = declarat × q; Artfest diferența;
   *   încasat < propus × q  (DISCOUNTED_COMMISSION): bază = încasat − accesorii; comision 10% din bază
   *                          (round_half_up); vânzătorul restul.
   * commissionCents = partea Artfest FĂRĂ accesorii, deci CHECK-urile existente rămân valabile:
   * vendorNet = încasat − comision − accesorii. Încasare sub accesorii => blocat în priceLine.
   */
  if (Number.isInteger(declaredUnitPriceCents) && declaredUnitPriceCents > 0) {
    const split = fairLineSplit({ grossCents: lineGrossCents, quantity, declaredUnitPriceCents, accessoriesUnitCents: accUnit, markupBps });
    return {
      listUnitPriceCents,
      quantity,
      lineListCents,
      lineDiscountCents,
      lineGrossCents,
      effectiveUnitPriceCents,
      financeRule: split.financeRule,
      commissionBps: markupBps,
      commissionCents: split.commissionCents,
      // comisionul „la listă” păstrează CHECK-urile de plafon: listă − accesorii − suma vânzătorului
      commissionOnListCents: lineListCents - split.accessoriesCents - split.vendorNetCents,
      artfestFundedDiscountCents: 0,
      accessoriesUnitCents: accUnit,
      accessoriesCents: split.accessoriesCents,
      vendorNetCents: split.vendorNetCents,
      declaredUnitPriceCents,
      markupBps,
      markupUnitCents: split.markupUnitCents,
      plannedMarkupCents: split.plannedMarkupCents,
      markupCents: split.commissionCents,
      proposedUnitPriceCents: split.proposedUnitPriceCents,
      baseCents: split.baseCents,
      declaredLineCents: split.declaredCents,
      // pentru afișare: suma vânzătorului dacă s-ar fi vândut la prețul propus
      vendorReduced: split.vendorReduced,
      markupReduced: split.vendorReduced,
      belowAccessories: split.belowAccessories,
      belowFloor: split.belowAccessories,
      floorUnitPriceCents: accUnit,
      minUnitVendorNetCents: minUnitVendorNetCents({ lineGrossCents, commissionCents: Math.max(0, split.commissionCents), quantity, accessoriesUnitCents: accUnit }),
    };
  }

  return {
    financeRule: commissionBps === 10000 ? FINANCE_RULES.ARTFEST_OWN : FINANCE_RULES.COMMISSION_PERCENT,
    listUnitPriceCents,
    quantity,
    lineListCents,
    lineDiscountCents,
    lineGrossCents,
    effectiveUnitPriceCents,
    commissionBps,
    commissionCents,
    commissionOnListCents,
    artfestFundedDiscountCents,
    accessoriesUnitCents: accUnit,
    accessoriesCents,
    vendorNetCents: vendorNetAfterDiscount + artfestFundedDiscountCents - accessoriesCents,
    // cea mai mică sumă a vânzătorului pe bucată (alocarea folosită la retururi)
    minUnitVendorNetCents: minUnitVendorNetCents({ lineGrossCents, commissionCents, artfestFundedDiscountCents, quantity, accessoriesUnitCents: accUnit }),
  };
}

const leiText = (cents) => (Number(cents || 0) / 100).toFixed(2).replace(".", ",");

// motivul „sumă negativă pentru vânzător”, explicat cu sumele liniei
export function floorBlockMessage(c) {
  return (
    `Prețul efectiv (${leiText(c.effectiveUnitPriceCents)} lei/buc.) nu acoperă ambalajele / accesoriile Artfest ` +
    `(${leiText(c.accessoriesUnitCents)} lei/buc.). Mărește prețul.`
  );
}

export function accessoriesBlockMessage(c) {
  const afterCommission = c.lineGrossCents - c.commissionCents + (c.artfestFundedDiscountCents || 0);
  return (
    `Accesoriile (${leiText(c.accessoriesCents)} lei) depășesc suma vânzătorului după comision ` +
    `(${leiText(afterCommission)} lei): vânzătorul ar primi o sumă negativă. ` +
    "Mărește prețul efectiv sau modifică accesoriile produsului."
  );
}

function discountSnapshot(d) {
  return d
    ? {
        id: d.id,
        name: d.name,
        type: d.type,
        percentBps: d.percentBps ?? null,
        amountCents: d.amountCents ?? null,
        scope: d.scope,
        fundingSource: d.fundingSource,
      }
    : null;
}

function summarize(computed) {
  const totals = {
    listCents: 0,
    discountCents: 0,
    totalPaidCents: 0,
    commissionCents: 0,
    accessoriesCents: 0,
    vendorNetCents: 0,
    artfestFundedDiscountCents: 0,
    // reducerea procentuală introdusă la casă (bon + produs, Artfest) și costul Artfest din ea
    manualDiscountCents: 0,
    artfestCostCents: 0,
    // partea Artfest, separat: comision (participanți), accesorii, produse proprii; total fără dublare
    artfest: { commissionCents: 0, accessoriesCents: 0, ownProductsCents: 0, totalCents: 0 },
  };
  const byVendor = new Map();
  for (const c of computed) {
    totals.listCents += c.lineListCents;
    totals.discountCents += c.lineDiscountCents;
    totals.totalPaidCents += c.lineGrossCents;
    totals.commissionCents += c.commissionCents;
    totals.accessoriesCents += c.accessoriesCents || 0;
    totals.vendorNetCents += c.vendorNetCents;
    totals.artfestFundedDiscountCents += c.artfestFundedDiscountCents;
    if (c.artfestOwned) totals.artfest.ownProductsCents += c.commissionCents;
    else totals.artfest.commissionCents += c.commissionCents;
    totals.artfest.accessoriesCents += c.accessoriesCents || 0;
    // costul Artfest (reducere peste partea Artfest) scade partea Artfest
    totals.artfest.totalCents += c.commissionCents + (c.accessoriesCents || 0) - (c.artfestFundedDiscountCents || 0);
    totals.manualDiscountCents += c.manualDiscount?.cents || 0;
    totals.artfestCostCents += c.manualDiscount ? c.artfestFundedDiscountCents : 0;
    const v = byVendor.get(c.vendorId) || {
      vendorId: c.vendorId,
      vendorName: c.vendorName || null,
      listCents: 0,
      discountCents: 0,
      grossCents: 0,
      commissionCents: 0,
      accessoriesCents: 0,
      vendorNetCents: 0,
      artfestFundedDiscountCents: 0,
      units: 0,
    };
    v.listCents += c.lineListCents;
    v.discountCents += c.lineDiscountCents;
    v.grossCents += c.lineGrossCents;
    v.commissionCents += c.commissionCents;
    v.accessoriesCents += c.accessoriesCents || 0;
    v.vendorNetCents += c.vendorNetCents;
    v.artfestFundedDiscountCents += c.artfestFundedDiscountCents;
    v.units += c.quantity;
    byVendor.set(c.vendorId, v);
  }
  return { totals, vendors: [...byVendor.values()] };
}

/* ===================== Reducerea procentuală la casă (Artfest) ===================== */

/*
 * Reducerea X% introdusă la casă, pe tot bonul (SALE) sau pe un produs (LINE), suportată EXCLUSIV
 * de Artfest. Se aplică PESTE calculul de bază al liniei (computeLine, neschimbat):
 *   reducere D (bani);  încasat = încasat de bază − D;  vânzător = suma de bază (neschimbată);
 *   partea Artfest = comision de bază − D  => commissionCents = max(0, ·),
 *                                             artfestFundedDiscountCents (cost Artfest) = max(0, −·);
 *   accesoriile rămân aceleași.
 * Fără cumul (regulament 11.4): linia cu reducere / preț redus existent nu primește reducerea
 * procentuală (pe bon e sărită, pe produs e refuzată).
 * Rotunjiri (bani întregi, jumătatea în sus):
 *   produs: D = round_half_up(încasat de bază × bps / 10000);
 *   bon:    D = round_half_up(subtotal eligibil × bps / 10000), împărțit pe linii proporțional cu
 *           încasatul de bază, cu banii rămași la cele mai mari resturi (la egalitate, ordinea coșului).
 */
export const MANUAL_DISCOUNT_SCOPES = Object.freeze({ SALE: "SALE", LINE: "LINE" });

function roundHalfUpBig(a, b) {
  const A = BigInt(a);
  const B = BigInt(b);
  return (2n * A + B) / (2n * B);
}

export function percentOfCents(amountCents, bps) {
  if (!(amountCents > 0) || !(bps > 0)) return 0;
  return Number(roundHalfUpBig(BigInt(amountCents) * BigInt(bps), 10000));
}

// `total` bani împărțiți proporțional cu `weights` (sumă exactă; cel mai mare rest, apoi ordinea)
export function allocateProportional(total, weights) {
  const sum = weights.reduce((s, w) => s + BigInt(w), 0n);
  if (!total || sum === 0n) return weights.map(() => 0);
  const T = BigInt(total);
  const parts = weights.map((w, i) => {
    const exact = T * BigInt(w);
    return { i, base: exact / sum, rem: exact % sum };
  });
  let left = T - parts.reduce((s, p) => s + p.base, 0n);
  const order = [...parts].sort((a, b) => (a.rem === b.rem ? a.i - b.i : a.rem > b.rem ? -1 : 1));
  for (const p of order) {
    if (left <= 0n) break;
    p.base += 1n;
    left -= 1n;
  }
  return parts.map((p) => Number(p.base));
}

export function applyArtfestDiscount(c, discountCents, scope, bps) {
  if (!(discountCents > 0)) return c;
  const share = c.commissionCents - (c.artfestFundedDiscountCents || 0) - discountCents;
  const lineGrossCents = c.lineGrossCents - discountCents;
  const commissionCents = Math.max(0, share);
  const artfestFundedDiscountCents = Math.max(0, -share);
  return {
    ...c,
    // calculul de bază (fără reducerea procentuală), pentru afișare / audit
    baseGrossCents: c.lineGrossCents,
    baseCommissionCents: c.commissionCents,
    lineDiscountCents: c.lineDiscountCents + discountCents,
    lineGrossCents,
    effectiveUnitPriceCents: Math.floor(lineGrossCents / c.quantity),
    commissionCents,
    ...(c.markupCents !== undefined ? { markupCents: commissionCents } : {}),
    artfestFundedDiscountCents,
    // vânzătorul: exact suma de bază
    vendorNetCents: c.vendorNetCents,
    minUnitVendorNetCents: minUnitVendorNetCents({
      lineGrossCents,
      commissionCents,
      artfestFundedDiscountCents,
      quantity: c.quantity,
      accessoriesUnitCents: c.accessoriesUnitCents || 0,
    }),
    manualDiscount: { scope, bps, cents: discountCents, fundingSource: "ARTFEST" },
  };
}

function addProblem(problems, c, reason) {
  let p = problems.find((x) => x.inventoryItemId === c.inventoryItemId);
  if (!p) {
    p = { inventoryItemId: c.inventoryItemId, title: c.title, reasons: [], messages: [] };
    problems.push(p);
  }
  if (!p.reasons.includes(reason)) {
    p.reasons.push(reason);
    p.messages.push(SALE_BLOCK_MESSAGES[reason]);
  }
}

function applyManualDiscounts(computed, problems, cart, saleDiscountBps) {
  const lineBps = new Map(cart.map((e) => [e.inventoryItemId, e.discountBps || null]));
  const out = computed.map((c) => ({ ...c, discountEligible: c.lineDiscountCents === 0, saleDiscountSkipped: false }));
  const pool = [];
  out.forEach((c, i) => {
    const bps = lineBps.get(c.inventoryItemId);
    if (bps) {
      if (!c.discountEligible) {
        addProblem(problems, c, "discount_not_cumulative");
        out[i] = { ...c, sellable: false };
        return;
      }
      out[i] = applyArtfestDiscount(c, percentOfCents(c.lineGrossCents, bps), MANUAL_DISCOUNT_SCOPES.LINE, bps);
    } else if (saleDiscountBps) {
      if (c.discountEligible) pool.push(i);
      else out[i] = { ...c, saleDiscountSkipped: true };
    }
  });
  const eligibleSubtotalCents = pool.reduce((s, i) => s + out[i].lineGrossCents, 0);
  const saleDiscountCents = saleDiscountBps ? percentOfCents(eligibleSubtotalCents, saleDiscountBps) : 0;
  if (saleDiscountCents > 0) {
    const parts = allocateProportional(saleDiscountCents, pool.map((i) => out[i].lineGrossCents));
    pool.forEach((i, k) => {
      out[i] = applyArtfestDiscount(out[i], parts[k], MANUAL_DISCOUNT_SCOPES.SALE, saleDiscountBps);
    });
  }
  // alocarea pe bucăți (retururi) nu poate da o sumă negativă vânzătorului
  for (const c of out) {
    if (c.manualDiscount && c.minUnitVendorNetCents < 0) {
      addProblem(problems, c, "manual_discount_unit_split");
      c.sellable = false;
    }
  }
  return {
    computed: out,
    discount: {
      saleDiscountBps: saleDiscountBps || null,
      eligibleSubtotalCents: saleDiscountBps ? eligibleSubtotalCents : 0,
      saleDiscountCents,
      skippedLines: out.filter((c) => c.saleDiscountSkipped).length,
    },
  };
}

/* ===================== Încărcarea contextului ===================== */

async function loadFairForPos(db) {
  const base = await ensureFair(db);
  return db.artfestFair.findUnique({
    where: { id: base.id },
    select: { id: true, key: true, title: true, salesOpen: true, commissionBps: true, nextSaleNumber: true, inventoryDeadlineAt: true, endsAt: true },
  });
}

// bucăți rezervate în retururi către vendor încă în pregătire (nu se mai vând)
async function heldInPreparingReturns(db, itemIds) {
  const map = new Map();
  if (!itemIds.length) return map;
  const lines = await db.artfestFairReturnLine.findMany({ where: { inventoryItemId: { in: itemIds } } });
  if (!lines.length) return map;
  const preparing = await db.artfestFairReturn.findMany({
    where: { id: { in: [...new Set(lines.map((l) => l.returnId))] }, status: "PREPARING" },
    select: { id: true },
  });
  const ids = new Set(preparing.map((r) => r.id));
  for (const l of lines) if (ids.has(l.returnId)) map.set(l.inventoryItemId, (map.get(l.inventoryItemId) || 0) + l.qtyFromStock);
  return map;
}

async function loadContext(db, fair, itemIds, now, { excludeReservationId = null } = {}) {
  const items = await db.artfestFairInventoryItem.findMany({ where: { id: { in: itemIds } } });
  const byId = new Map(items.map((i) => [i.id, i]));
  // liniile Artfest (stoc propriu) nu au înscriere / vânzător
  const registrationIds = distinctIds(items, "registrationId");
  const vendorIds = distinctIds(items, "vendorId");
  const productIds = [...new Set(items.map((i) => i.productId).filter(Boolean))];
  const [registrations, vendors, discounts, held, products, holds] = await Promise.all([
    registrationIds.length
      ? db.artfestFairRegistration.findMany({
          where: { id: { in: registrationIds } },
          select: { id: true, status: true, pricingModel: true },
        })
      : [],
    vendorIds.length ? db.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, displayName: true } }) : [],
    db.artfestFairDiscount.findMany({ where: { fairId: fair.id, status: "ACTIVE" } }),
    heldInPreparingReturns(db, itemIds),
    productIds.length
      ? db.product.findMany({
          where: { id: { in: productIds } },
          select: { id: true, moderationStatus: true, isActive: true, isHidden: true, orderMode: true },
        })
      : [],
    // rezervările online care țin stocul ACUM (fără rezervarea care se finalizează)
    loadReservationHolds(db, { fairId: fair.id, itemIds, now, excludeReservationId }),
  ]);
  return {
    byId,
    registrations: new Map(registrations.map((r) => [r.id, r.status])),
    // înscrieri vechi / fără câmp => regula actuală
    pricingModels: new Map(registrations.map((r) => [r.id, r.pricingModel || PRICING_MODELS.COMMISSION])),
    vendors: new Map(vendors.map((v) => [v.id, v.displayName])),
    products: new Map(products.map((p) => [p.id, p])),
    discounts,
    held,
    holds,
  };
}

/*
 * O linie de coș. UN SINGUR calcul pentru toate înscrierile aprobate, indiferent de
 * pricingModel: computeLine (comisionul fair.commissionBps din prețul efectiv; vendorul
 * primește restul). Prețul de listă = prețul final (Admin) sau, fără el, prețul declarat.
 * La casă se poate introduce un preț efectiv: sub etichetă = reducere pe linie (scade și
 * comisionul, și suma vendorului); peste etichetă = doar cu confirmare. Prețul introdus
 * înlocuiește reducerea automată. pricingModel-ul înscrierii se salvează neschimbat pe linie.
 */
function priceLine({ fair, line, pricingModel, entry, discounts, now, legacyArtfestFunding = false }) {
  const discount = pickDiscount(discounts, line, entry.quantity, now, { legacyArtfestFunding });

  const labelUnit = fairSalePriceCents(line);
  const manual = entry.effectiveUnitPriceCents != null;
  const aboveLabel = manual && entry.effectiveUnitPriceCents > labelUnit;
  // eticheta fără preț tipărit: nu există un preț de pe etichetă de confirmat
  const blankLabel = Boolean(line.labelGeneratedAt) && line.labelPriceCents == null;
  const priceReasons = [];
  let applied = discount;
  // prețul de listă al liniei: eticheta; peste etichetă (confirmat) = prețul introdus, fără reducere
  let listUnit = labelUnit;
  if (manual) {
    if (aboveLabel) {
      if (!entry.aboveLabelConfirmed && !blankLabel) priceReasons.push("price_above_label_unconfirmed");
      listUnit = entry.effectiveUnitPriceCents;
      applied = null;
    } else {
      const perUnit = labelUnit - entry.effectiveUnitPriceCents;
      // reducere pe linie, fără regulă salvată (nu se creează alocare de reducere)
      applied = perUnit > 0 ? { type: "FIXED_AMOUNT", amountCents: perUnit, fundingSource: "VENDOR", manual: true } : null;
    }
  }
  // produs Artfest (stoc propriu): încasarea e integral Artfest (100%); participanții: comisionul târgului
  // + „Ambalare și accesorii” (doar participanții), valorile curente ale liniei
  const ownedByArtfest = isArtfestOwned(line);
  const accessoriesUnitCents = ownedByArtfest ? 0 : Number(line.accessoriesUnitCents) || 0;
  // participanți, vânzări noi: prețul declarat integral vânzătorului + adaos 10% + accesorii (Artfest).
  // legacyArtfestFunding (doar reproducerea vânzărilor istorice): regula veche, comision din prețul efectiv.
  const useDeclaredRule = !ownedByArtfest && !legacyArtfestFunding && !legacyCommissionRuleActive() && Number(line.priceSnapshotCents) > 0;
  const c = computeLine({
    listUnitPriceCents: listUnit,
    quantity: entry.quantity,
    commissionBps: lineCommissionBps(line, fair.commissionBps),
    discount: applied,
    accessoriesUnitCents,
    ...(useDeclaredRule ? { declaredUnitPriceCents: line.priceSnapshotCents, markupBps: ARTFEST_MARKUP_BPS } : {}),
  });
  // regula actuală: încasarea trebuie să acopere accesoriile (și pe fiecare bucată, la retururi)
  if (c.financeRule === FINANCE_RULES.DECLARED_PLUS_MARKUP || c.financeRule === FINANCE_RULES.DISCOUNTED_COMMISSION) {
    if (c.belowAccessories || c.vendorNetCents < 0 || c.minUnitVendorNetCents < 0) priceReasons.push("price_below_accessories");
  } else if (c.accessoriesCents > 0 && (c.vendorNetCents < 0 || c.minUnitVendorNetCents < 0)) priceReasons.push("accessories_exceed_vendor_net");
  return {
    c: {
      ...c,
      // lista exactă a accesoriilor pe bucată (snapshot la vânzare)
      accessories: accessoriesUnitCents > 0 ? accessoryItems(line.accessories) : [],
      // regula înscrierii, neschimbată (nu se înregistrează acceptări)
      pricingModel: !isArtfestOwned(line) && isFairPriceModel(pricingModel) ? PRICING_MODELS.FAIR_PRICE : PRICING_MODELS.COMMISSION,
      artfestOwned: isArtfestOwned(line),
      // prețul de vânzare actual (etichetă) și cel tipărit pe etichetă
      labelUnitPriceCents: labelUnit,
      printedLabelPriceCents: line.labelPriceCents ?? null,
      // prețul declarat de vendor și prețul propus (declarat + 10% + accesorii)
      vendorBaseUnitPriceCents: line.priceSnapshotCents,
      suggestedUnitPriceCents: ownedByArtfest ? null : legacyCommissionRuleActive() ? suggestedFinalPriceCents(line.priceSnapshotCents, fair.commissionBps) : proposedFinalPriceCents(line),
      priceSetManually: manual,
      priceAboveLabel: aboveLabel,
    },
    // reducerea automată (regulă salvată) doar când prețul nu e introdus manual
    discount: manual ? null : discount,
    priceReasons,
  };
}

// motivele care dispar când prețul efectiv e introdus la casă (orice înscriere aprobată)
const PRICE_AT_CHECKOUT_REASONS = Object.freeze(["label_outdated", "label_blank_price", "final_price_missing"]);

function removeReason(reasons, reason) {
  const i = reasons.indexOf(reason);
  if (i >= 0) reasons.splice(i, 1);
}

/*
 * Calculează coșul pe server. Întoarce liniile calculate și problemele
 * (motive de blocare) pe fiecare linie; nu scrie nimic.
 */
function priceCart(fair, cart, ctx, now, saleDiscountBps = null) {
  const problems = [];
  const computed = [];
  for (const entry of cart) {
    const line = ctx.byId.get(entry.inventoryItemId);
    if (!line) {
      problems.push({ inventoryItemId: entry.inventoryItemId, reasons: ["not_found"], messages: ["Produsul nu există în inventarul târgului."] });
      continue;
    }
    const pricingModel = ctx.pricingModels?.get(line.registrationId) || PRICING_MODELS.COMMISSION;
    const reasons = saleBlockReasons({
      fair,
      line,
      registrationStatus: ctx.registrations.get(line.registrationId),
      pricingModel,
      product: line.productId ? ctx.products.get(line.productId) || null : null,
      quantity: entry.quantity,
      heldQty: ctx.held.get(line.id) || 0,
    });
    const { c, discount, priceReasons } = priceLine({
      fair,
      line,
      pricingModel,
      entry,
      discounts: ctx.discounts,
      now,
      legacyArtfestFunding: Boolean(ctx.legacyArtfestFunding),
    });
    for (const r of priceReasons) if (!reasons.includes(r)) reasons.push(r);
    const hold = ctx.holds?.get(line.id) || null;
    if (reservedBlocks({ line, quantity: entry.quantity, heldQty: ctx.held.get(line.id) || 0, hold })) reasons.push("reserved_online");
    // prețul introdus în POS: eticheta doar identifică produsul => o etichetă cu preț vechi sau fără
    // preț nu blochează; la eticheta fără preț nici lipsa prețului final (prețul vine de la casă)
    if (c.priceSetManually) {
      removeReason(reasons, "label_outdated");
      if (reasons.includes("label_blank_price")) {
        removeReason(reasons, "label_blank_price");
        removeReason(reasons, "final_price_missing");
      }
    }
    if (reasons.length) {
      problems.push({
        inventoryItemId: line.id,
        title: line.titleSnapshot,
        reasons,
        messages: reasons.map((r) =>
          r === "accessories_exceed_vendor_net"
            ? accessoriesBlockMessage(c)
            : r === "price_below_accessories"
              ? floorBlockMessage(c)
              : r === "reserved_online"
                ? reservedOnlineMessage(hold)
                : SALE_BLOCK_MESSAGES[r]
        ),
        ...(reasons.includes("reserved_online") ? { reservations: hold?.reservations || [] } : {}),
      });
    }
    computed.push({
      ...c,
      inventoryItemId: line.id,
      vendorId: line.vendorId,
      vendorName: ownerName(line.vendorId, ctx.vendors),
      title: line.titleSnapshot,
      variantLabel: line.variantLabel || null,
      barcodeDisplay: formatFairBarcode(line.barcode),
      discount: discountSnapshot(discount),
      discountEntity: discount,
      line,
      sellable: reasons.length === 0,
    });
  }
  // reducerea procentuală (bon / produs) peste calculul de bază, suportată de Artfest
  const applied = applyManualDiscounts(computed, problems, cart, saleDiscountBps);
  return { computed: applied.computed, problems, discount: applied.discount };
}

function publicLine(c) {
  // eslint-disable-next-line no-unused-vars
  const { discountEntity, line, ...rest } = c;
  return rest;
}

/* ===================== Deschiderea vânzărilor ===================== */

export async function getPosStatus({ db = prisma } = {}) {
  const fair = await loadFairForPos(db);
  // termenul pentru inventar (POS -> „Adaugă produs” folosește fluxul de inventar manual, cu aceeași limită)
  const now = Date.now();
  const deadlinePassed = Boolean(fair.inventoryDeadlineAt) && now >= new Date(fair.inventoryDeadlineAt).getTime();
  const ended = Boolean(fair.endsAt) && now > new Date(fair.endsAt).getTime();
  return {
    salesOpen: Boolean(fair.salesOpen),
    commissionBps: fair.commissionBps,
    fairTitle: fair.title,
    inventoryDeadlineAt: fair.inventoryDeadlineAt || null,
    inventoryOpen: !deadlinePassed && !ended,
  };
}

export async function setSalesOpen({ open, adminId, db = prisma }) {
  if (typeof open !== "boolean") {
    throw new FairError(400, "invalid_sales_open", "Spune dacă vânzările se deschid sau se închid.");
  }
  const fair = await loadFairForPos(db);
  await db.artfestFair.update({ where: { id: fair.id }, data: { salesOpen: open } });
  void adminId;
  return getPosStatus({ db });
}

/* ===================== Scanare ===================== */

export async function scanBarcode({ barcode, db = prisma, now = new Date() }) {
  const code = normalizeScannedBarcode(barcode);
  if (!BARCODE_RE.test(code)) {
    throw new FairError(404, "barcode_not_found", "Codul scanat nu există în inventarul târgului.");
  }
  const fair = await loadFairForPos(db);
  const line = await db.artfestFairInventoryItem.findUnique({ where: { barcode: code } });
  if (!line) throw new FairError(404, "barcode_not_found", "Codul scanat nu există în inventarul târgului.");

  const ctx = await loadContext(db, fair, [line.id], now);
  return describeItem({ fair, line, ctx, now });
}

/*
 * Starea unei linii de inventar la casă (o bucată): ACEEAȘI pentru scanare și căutarea manuală.
 * Nu scrie nimic; adăugarea în coș trece tot prin /pos/scan + preview + încasare.
 */
function describeItem({ fair, line, ctx, now }) {
  const heldQty = ctx.held.get(line.id) || 0;
  const pricingModel = ctx.pricingModels.get(line.registrationId) || PRICING_MODELS.COMMISSION;
  const reasons = saleBlockReasons({
    fair,
    line,
    registrationStatus: ctx.registrations.get(line.registrationId),
    pricingModel,
    product: line.productId ? ctx.products.get(line.productId) || null : null,
    quantity: 1,
    heldQty,
  });
  const { c: unit, discount, priceReasons } = priceLine({ fair, line, pricingModel, entry: { quantity: 1 }, discounts: ctx.discounts, now });
  // accesorii mai mari decât suma vânzătorului la prețul etichetei: explicat de la scanare
  // (un preț efectiv mai mare introdus la casă poate rezolva; verificarea finală e la încasare)
  // la fel prețul etichetei sub declarat + accesorii (regula actuală)
  for (const r of ["accessories_exceed_vendor_net", "price_below_accessories"]) if (priceReasons.includes(r)) reasons.push(r);
  // rezervările online: stoc fizic / rezervat / disponibil pentru vânzare
  const hold = ctx.holds?.get(line.id) || null;
  const reservedQty = hold?.qty || 0;
  const stockQty = Math.max(0, (line.availableQty || 0) - heldQty);
  if (reservedBlocks({ line, quantity: 1, heldQty, hold })) reasons.push("reserved_online");
  return {
    // regula înscrierii + prețurile afișate pe rând (scanarea NU înregistrează vânzarea)
    pricingModel,
    // prețul efectiv se poate introduce la casă pentru orice înscriere aprobată
    canEditPrice: true,
    labelPriceCents: line.labelPriceCents ?? null,
    salePriceCents: fairSalePriceCents(line),
    // prețul declarat de vendor (integral al lui) + prețul propus (declarat + 10% + accesorii)
    vendorPriceCents: line.priceSnapshotCents,
    suggestedPriceCents: isArtfestOwned(line) ? null : legacyCommissionRuleActive() ? suggestedFinalPriceCents(line.priceSnapshotCents, fair.commissionBps) : proposedFinalPriceCents(line),
    // regula aplicată la vânzare + valorile la prețul de pe etichetă (după reducerea automată, dacă există)
    financeRule: unit.financeRule,
    declaredUnitPriceCents: unit.declaredUnitPriceCents ?? null,
    markupUnitCents: unit.markupUnitCents ?? null,
    proposedUnitPriceCents: unit.proposedUnitPriceCents ?? null,
    floorUnitPriceCents: unit.floorUnitPriceCents ?? null,
    markupReduced: Boolean(unit.markupReduced),
    commissionBps: unit.commissionBps,
    // produs Artfest (stoc propriu): încasarea e integral Artfest
    artfestOwned: isArtfestOwned(line),
    artfestUnitCents: unit.commissionCents + unit.accessoriesCents,
    commissionUnitCents: unit.commissionCents,
    // „Ambalare și accesorii” pe bucată (reținute din partea vânzătorului, revin Artfest)
    accessoriesUnitCents: unit.accessoriesUnitCents,
    accessories: unit.accessories,
    vendorUnitCents: unit.vendorNetCents,
    inventoryItemId: line.id,
    // starea liniei: SUBMITTED = „Produs în inventar, nerecepționat” (POS deschide fișa de recepție;
    // prezența fizică o confirmă Adminul, nu scanarea)
    status: line.status,
    notReceived: line.status === "SUBMITTED",
    // aceeași regulă ca în panoul Recepție (participare aprobată, sau anulată => doar pentru retur);
    // recepția însăși trece prin POST /inventory/:id/receive, cu validările ei
    canReceive: line.fairId === fair.id && canReceiveLine(line, ctx.registrations.get(line.registrationId)),
    returnOnly: line.status === "SUBMITTED" && ctx.registrations.get(line.registrationId) === "CANCELLED",
    // eticheta e opțională (nu blochează vânzarea); doar informativ
    labelMissing: !line.labelGeneratedAt,
    declaredQty: line.declaredQty,
    receivedQty: line.receivedQty || 0,
    registrationStatus: isArtfestOwned(line) ? null : ctx.registrations.get(line.registrationId) || null,
    saleBlocked: Boolean(line.saleBlockedAt),
    storeName: line.storeNameSnapshot || null,
    barcode: line.barcode,
    barcodeDisplay: formatFairBarcode(line.barcode),
    title: line.titleSnapshot,
    variantLabel: line.variantLabel || null,
    imageUrl: line.imageUrlSnapshot || null,
    vendor: { id: line.vendorId || null, name: ownerName(line.vendorId, ctx.vendors) },
    priceCents: fairSalePriceCents(line),
    unitPriceAfterDiscountCents: unit.lineGrossCents,
    discount: discountSnapshot(discount),
    availableQty: stockQty,
    // stocul fizic de la căsuță, cantitatea rezervată online și cât se poate vinde direct
    physicalQty: line.availableQty || 0,
    reservedQty,
    freeQty: Math.max(0, stockQty - reservedQty),
    reservations: hold?.reservations || [],
    sellable: reasons.length === 0 || reasons.every((r) => PRICE_AT_CHECKOUT_REASONS.includes(r) || r === "accessories_exceed_vendor_net" || r === "price_below_accessories"),
    // eticheta are alt preț sau nu are preț: vânzarea merge doar cu prețul introdus la casă (fără retipărire)
    requiresPrice: reasons.some((r) => PRICE_AT_CHECKOUT_REASONS.includes(r)),
    blankPriceLabel: line.labelGeneratedAt != null && line.labelPriceCents == null,
    reasons,
    messages: reasons.map((r) =>
      r === "accessories_exceed_vendor_net"
        ? accessoriesBlockMessage(unit)
        : r === "price_below_accessories"
          ? floorBlockMessage(unit)
          : r === "reserved_online"
            ? reservedOnlineMessage(hold)
            : SALE_BLOCK_MESSAGES[r]
    ),
  };
}

/* ===================== Căutare manuală ===================== */

/*
 * Căutarea manuală din POS (etichetă care nu se scanează): după denumire, variantă, cod AF
 * (cu / fără cratime, întreg sau parțial), vânzător / magazin. Fără diacritice și majuscule;
 * toate cuvintele trebuie să apară. Nu scrie nimic: rezultatele au aceeași stare ca la scanare
 * (describeItem), iar adăugarea în coș trece prin același flux validat (/pos/scan -> coș -> încasare).
 * Produsele nerecepționate / indisponibile apar, cu motivul, dar sellable = false.
 */
export const POS_SEARCH_LIMIT = 20;
const POS_SEARCH_MIN_LENGTH = 2;
const POS_SEARCH_DESCRIBE_LIMIT = 60;

export function foldSearchText(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const compactCode = (value) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export async function searchPosProducts({ q, db = prisma, now = new Date() } = {}) {
  const term = foldSearchText(q).slice(0, 100);
  if (term.replace(/\s/g, "").length < POS_SEARCH_MIN_LENGTH) {
    return { q: term, items: [], total: 0, minLength: POS_SEARCH_MIN_LENGTH };
  }
  const tokens = [...new Set(term.split(" ").filter(Boolean))].slice(0, 8);
  const fair = await loadFairForPos(db);
  // doar câmpurile de căutare; liniile complete se citesc doar pentru rezultatele afișate
  const rows = await db.artfestFairInventoryItem.findMany({
    where: { fairId: fair.id, status: { notIn: ["DRAFT", "CANCELLED"] } },
    select: { id: true, titleSnapshot: true, variantLabel: true, storeNameSnapshot: true, vendorId: true, barcode: true },
  });
  const vendorIds = distinctIds(rows);
  const vendors = vendorIds.length ? await db.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, displayName: true } }) : [];
  const names = new Map(vendors.map((v) => [v.id, v.displayName]));

  const compactTerm = compactCode(term);
  const matches = [];
  for (const r of rows) {
    const title = foldSearchText(r.titleSnapshot);
    const text = [title, foldSearchText(r.variantLabel), foldSearchText(r.storeNameSnapshot), foldSearchText(ownerName(r.vendorId, names))].join(" ");
    const code = compactCode(r.barcode);
    const ok = tokens.every((t) => text.includes(t) || (compactCode(t).length >= 2 && code.includes(compactCode(t))));
    if (!ok) continue;
    // 0 = cod identic, 1 = cod parțial, 2 = denumirea începe cu căutarea, 3 = restul
    const score = code === compactTerm ? 0 : compactTerm.length >= 3 && code.includes(compactTerm) ? 1 : title.startsWith(tokens[0]) ? 2 : 3;
    matches.push({ id: r.id, score, title });
  }
  matches.sort((a, b) => a.score - b.score || a.title.localeCompare(b.title, "ro") || (a.id < b.id ? -1 : 1));
  const picked = matches.slice(0, POS_SEARCH_DESCRIBE_LIMIT);
  if (!picked.length) return { q: term, items: [], total: 0 };

  const ctx = await loadContext(db, fair, picked.map((m) => m.id), now);
  const rank = new Map(picked.map((m, i) => [m.id, i]));
  const items = picked
    .map((m) => ctx.byId.get(m.id))
    .filter(Boolean)
    .map((line) => describeItem({ fair, line, ctx, now }))
    // la aceeași relevanță: întâi produsele vandabile
    .sort((a, b) => {
      const sa = matches[rank.get(a.inventoryItemId)].score;
      const sb = matches[rank.get(b.inventoryItemId)].score;
      if (sa !== sb) return sa - sb;
      if (a.sellable !== b.sellable) return a.sellable ? -1 : 1;
      return rank.get(a.inventoryItemId) - rank.get(b.inventoryItemId);
    })
    .slice(0, POS_SEARCH_LIMIT);
  return { q: term, items, total: matches.length };
}

/* ===================== Preview ===================== */

// excludeReservationId: DOAR intern (finalizarea din rezervare), niciodată din corpul cererii HTTP
export async function previewSale({ body = {}, db = prisma, now = new Date(), excludeReservationId = null }) {
  const cart = parseCartLines(body.lines);
  const { saleDiscountBps } = parseSaleDiscount(body);
  const fair = await loadFairForPos(db);
  const ctx = await loadContext(db, fair, cart.map((l) => l.inventoryItemId), now, { excludeReservationId });
  const { computed, problems, discount } = priceCart(fair, cart, ctx, now, saleDiscountBps);
  const { totals, vendors } = summarize(computed);
  return {
    canConfirm: problems.length === 0,
    problems,
    lines: computed.map(publicLine),
    totals,
    vendors,
    commissionBps: fair.commissionBps,
    // reducerea pe bon + costul Artfest (confirmare explicită obligatorie la încasare dacă > 0)
    discount,
    artfestCost: {
      cents: totals.artfestCostCents,
      requiresConfirmation: totals.artfestCostCents > 0,
      message: totals.artfestCostCents > 0 ? ARTFEST_COST_UNCONFIRMED_MESSAGE : null,
    },
  };
}

/* ===================== Vânzarea ===================== */

function serializeSaleRow(sale, lines = [], allocations = [], movements = []) {
  return {
    id: sale.id,
    saleNumber: sale.saleNumber,
    receiptReference: sale.receiptReference,
    // referință internă - NU bon fiscal
    fiscal: false,
    status: sale.status,
    currency: sale.currency,
    listCents: sale.listCents,
    discountCents: sale.discountCents,
    totalPaidCents: sale.totalPaidCents,
    commissionCents: sale.commissionCents,
    accessoriesCents: sale.accessoriesCents || 0,
    vendorNetCents: sale.vendorNetCents,
    // reducerea procentuală la casă (Artfest)
    saleDiscountBps: sale.saleDiscountBps ?? null,
    manualDiscountCents: sale.manualDiscountCents || 0,
    artfestCostConfirmed: Boolean(sale.artfestCostConfirmed),
    artfestCostCents: lines.reduce((sum, l) => sum + ((l.manualDiscountCents || 0) > 0 ? l.artfestFundedDiscountCents || 0 : 0), 0),
    paymentMethod: sale.paymentMethod,
    cashCents: sale.cashCents ?? null,
    cardCents: sale.cardCents ?? null,
    soldAt: sale.soldAt,
    voidedAt: sale.voidedAt || null,
    createdById: sale.createdById,
    notes: sale.notes || null,
    lines: lines.map((l) => ({
      id: l.id,
      inventoryItemId: l.inventoryItemId,
      vendorId: l.vendorId,
      title: l.titleSnapshot,
      variantLabel: l.variantLabel || null,
      barcode: l.barcodeSnapshot,
      barcodeDisplay: formatFairBarcode(l.barcodeSnapshot),
      quantity: l.quantity,
      listUnitPriceCents: l.listUnitPriceCents,
      lineListCents: l.lineListCents,
      lineDiscountCents: l.lineDiscountCents,
      lineGrossCents: l.lineGrossCents,
      effectiveUnitPriceCents: l.effectiveUnitPriceCents,
      commissionBps: l.commissionBps,
      commissionCents: l.commissionCents,
      commissionOnListCents: l.commissionOnListCents,
      artfestFundedDiscountCents: l.artfestFundedDiscountCents,
      // „Ambalare și accesorii” salvate la vânzare (lista exactă, pe bucată + totalul liniei)
      accessoriesUnitCents: l.accessoriesUnitCents || 0,
      accessoriesCents: l.accessoriesCents || 0,
      accessories: accessoryItems(l.accessoriesSnapshot),
      // regula financiară salvată la vânzare (liniile vechi: COMMISSION_PERCENT) + valorile ei
      financeRule: l.financeRule || FINANCE_RULES.COMMISSION_PERCENT,
      declaredUnitPriceCents: l.declaredUnitPriceCents ?? null,
      markupUnitCents: l.markupUnitCents ?? null,
      proposedUnitPriceCents: l.proposedUnitPriceCents ?? null,
      vendorNetCents: l.vendorNetCents,
      // regula salvată la vânzare (liniile vechi: COMMISSION)
      pricingModel: l.pricingModel || PRICING_MODELS.COMMISSION,
      vendorBaseUnitPriceCents: l.vendorBaseUnitPriceCents ?? null,
      priceSetManually: Boolean(l.priceSetManually),
      returnedQty: l.returnedQty || 0,
      manualDiscount: manualDiscountOf(l),
      discount: allocations.find((a) => a.saleLineId === l.id)?.snapshot || manualDiscountSnapshot(l),
      movements: movements.filter((m) => m.saleLineId === l.id).map((m) => ({ id: m.id, type: m.type, quantity: m.quantity })),
    })),
  };
}

// reducerea procentuală la casă salvată pe linie (null = fără)
export function manualDiscountOf(l) {
  if (!((l?.manualDiscountCents || 0) > 0)) return null;
  return { scope: l.manualDiscountScope, bps: l.manualDiscountBps, cents: l.manualDiscountCents, fundingSource: "ARTFEST" };
}

// aceeași formă ca reducerile automate (rapoarte / vânzători: „(Artfest)”)
export function manualDiscountSnapshot(l) {
  const m = manualDiscountOf(l);
  if (!m) return null;
  const pct = (m.bps / 100).toLocaleString("ro-RO", { maximumFractionDigits: 2 });
  return {
    id: null,
    name: m.scope === MANUAL_DISCOUNT_SCOPES.SALE ? `Reducere bon ${pct}%` : `Reducere produs ${pct}%`,
    type: "PERCENT",
    percentBps: m.bps,
    amountCents: null,
    scope: m.scope === MANUAL_DISCOUNT_SCOPES.SALE ? "SALE" : "LINE",
    fundingSource: "ARTFEST",
    manual: true,
  };
}

async function loadSale(db, saleId) {
  const sale = await db.artfestFairSale.findUnique({ where: { id: saleId } });
  if (!sale) throw new FairError(404, "sale_not_found", "Vânzarea nu a fost găsită.");
  const lines = await db.artfestFairSaleLine.findMany({ where: { saleId: sale.id }, orderBy: { createdAt: "asc" } });
  const lineIds = lines.map((l) => l.id);
  const [allocations, movements, vendors] = await Promise.all([
    lineIds.length ? db.artfestFairSaleLineDiscount.findMany({ where: { saleLineId: { in: lineIds } } }) : [],
    lineIds.length ? db.artfestFairStockMovement.findMany({ where: { saleLineId: { in: lineIds } } }) : [],
    db.vendor.findMany({ where: { id: { in: distinctIds(lines) } }, select: { id: true, displayName: true } }),
  ]);
  const out = serializeSaleRow(sale, lines, allocations, movements);
  const names = new Map(vendors.map((v) => [v.id, v.displayName]));
  for (const l of out.lines) {
    l.vendorName = ownerName(l.vendorId, names);
    l.artfestOwned = isArtfestOwned(l);
  }
  out.vendors = summarizeSaleLines(out.lines);
  // retururile / anularea vânzării (clienți)
  const returns = await db.artfestFairSaleReturn.findMany({ where: { saleId: sale.id }, orderBy: { createdAt: "asc" } });
  const returnLines = returns.length
    ? await db.artfestFairSaleReturnLine.findMany({ where: { returnId: { in: returns.map((r) => r.id) } } })
    : [];
  out.returns = returns.map((r) => ({
    id: r.id,
    type: r.type,
    reference: r.reference,
    reason: r.reason,
    refundMethod: r.refundMethod,
    refundCents: r.refundCents,
    commissionReversedCents: r.commissionReversedCents,
    artfestFundedReversedCents: r.artfestFundedReversedCents,
    accessoriesReversedCents: r.accessoriesReversedCents || 0,
    vendorNetReversedCents: r.vendorNetReversedCents,
    createdAt: r.createdAt,
    lines: returnLines
      .filter((l) => l.returnId === r.id)
      .map((l) => ({
        id: l.id,
        saleLineId: l.saleLineId,
        quantity: l.quantity,
        disposition: l.disposition,
        conditionNote: l.conditionNote || null,
        // cine suportă rambursarea (NOT_RESTOCKED / NOT_RETURNED) + motivul intern (doar Admin)
        refundResponsibility: l.refundResponsibility || null,
        responsibilityReason: l.responsibilityReason || null,
        refundCents: l.refundCents,
        commissionReversedCents: l.commissionReversedCents,
        artfestFundedReversedCents: l.artfestFundedReversedCents,
        accessoriesReversedCents: l.accessoriesReversedCents || 0,
        vendorNetReversedCents: l.vendorNetReversedCents,
        vendorAffected: l.refundResponsibility !== "ARTFEST",
        vendorNetImpactCents: l.refundResponsibility === "ARTFEST" ? 0 : l.vendorNetReversedCents,
        artfestBorneRefundCents: l.refundResponsibility === "ARTFEST" ? l.refundCents : 0,
      })),
  }));
  out.refundedCents = returns.reduce((sum, r) => sum + r.refundCents, 0);
  out.actions = {
    canVoid: sale.status === "COMPLETED" && lines.every((l) => !l.returnedQty),
    canReturn: ["COMPLETED", "PARTIALLY_RETURNED"].includes(sale.status),
  };
  return out;
}

function summarizeSaleLines(lines) {
  const map = new Map();
  for (const l of lines) {
    const v = map.get(l.vendorId) || { vendorId: l.vendorId, vendorName: l.vendorName || null, grossCents: 0, commissionCents: 0, accessoriesCents: 0, vendorNetCents: 0, artfestFundedDiscountCents: 0, units: 0 };
    v.grossCents += l.lineGrossCents;
    v.commissionCents += l.commissionCents;
    v.accessoriesCents += l.accessoriesCents || 0;
    v.vendorNetCents += l.vendorNetCents;
    v.artfestFundedDiscountCents += l.artfestFundedDiscountCents;
    v.units += l.quantity;
    map.set(l.vendorId, v);
  }
  return [...map.values()];
}

export async function getSale({ id, db = prisma }) {
  return loadSale(db, String(id || ""));
}

export async function listSales({ limit = 50, db = prisma } = {}) {
  const fair = await ensureFair(db);
  const rows = await db.artfestFairSale.findMany({
    where: { fairId: fair.id },
    orderBy: { saleNumber: "desc" },
    take: Math.min(Math.max(Number(limit) || 50, 1), 200),
  });
  const lines = rows.length
    ? await db.artfestFairSaleLine.findMany({ where: { saleId: { in: rows.map((r) => r.id) } } })
    : [];
  const vendorIds = distinctIds(lines);
  const vendors = vendorIds.length ? await db.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, displayName: true } }) : [];
  const names = new Map(vendors.map((v) => [v.id, v.displayName]));
  return {
    items: rows.map((s) => {
      const own = lines.filter((l) => l.saleId === s.id);
      return {
        id: s.id,
        saleNumber: s.saleNumber,
        receiptReference: s.receiptReference,
        soldAt: s.soldAt,
        totalPaidCents: s.totalPaidCents,
        paymentMethod: s.paymentMethod,
        status: s.status,
        units: own.reduce((sum, l) => sum + l.quantity, 0),
        returnedUnits: own.reduce((sum, l) => sum + (l.returnedQty || 0), 0),
        vendors: [...new Set(own.map((l) => ownerName(l.vendorId, names) || l.vendorId))],
      };
    }),
  };
}

async function findSaleByKey(db, key) {
  return db.artfestFairSale.findUnique({ where: { idempotencyKey: key }, select: { id: true, requestHash: true } });
}

/*
 * legacyArtfestFunding: DOAR pentru reproducerea vânzărilor istorice (teste / date vechi),
 * când reducerile „finanțate de Artfest” încă se aplicau. Nu e expus de nicio rută: POS-ul
 * real aplică întotdeauna 10% / 90% din prețul efectiv.
 */
/*
 * reservation (DOAR intern, finalizarea din rezervarea online; nu vine din corpul cererii HTTP):
 *   { id, beforeSale(tx), afterSale(tx, saleId) } - rezervarea proprie nu blochează bucățile ei, iar
 *   verificarea stării + legarea vânzării de rezervare rulează în ACEEAȘI tranzacție, sub lock-ul POS
 *   (anularea / expirarea / finalizarea simultană nu pot produce o vânzare fără rezervare sau invers).
 */
export async function createSale({ body = {}, idempotencyKey, adminId, db = prisma, now = new Date(), legacyArtfestFunding = false, reservation = null }) {
  const key = requireIdempotencyKey(idempotencyKey);
  const cart = parseCartLines(body.lines);
  const paymentMethod = String(body.paymentMethod || "").trim();
  if (!POS_PAYMENT_METHODS.includes(paymentMethod)) {
    throw new FairError(400, "invalid_payment_method", "Alege metoda de plată: numerar sau card.", {
      fields: { paymentMethod: "CASH sau CARD." },
    });
  }
  const notes = cleanText(body.note);
  const saleDiscount = parseSaleDiscount(body);
  const requestHash = requestHashFor(cart, paymentMethod, notes, saleDiscount);

  // retry / dublu click: aceeași cheie => aceeași vânzare (sau 409 dacă s-a schimbat conținutul)
  const replay = async () => {
    const existing = await findSaleByKey(db, key);
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw new FairError(409, "idempotency_conflict", "Cheia operației a fost folosită pentru o altă vânzare.");
    }
    return { replayed: true, sale: await loadSale(db, existing.id) };
  };
  const early = await replay();
  if (early) return early;

  let saleId;
  let replayedInTx = false;
  try {
    saleId = await db.$transaction(async (tx) => {
      const base = await ensureFair(tx);
      // 1. lock pe târg (serializează vânzările și numerotarea)
      await lockFairPos(tx, base.id);

      const again = await findSaleByKey(tx, key);
      if (again) {
        if (again.requestHash !== requestHash) {
          throw new FairError(409, "idempotency_conflict", "Cheia operației a fost folosită pentru o altă vânzare.");
        }
        replayedInTx = true;
        return again.id;
      }

      // 2. salesOpen recitit sub lock
      const fair = await tx.artfestFair.findUnique({
        where: { id: base.id },
        select: { id: true, salesOpen: true, commissionBps: true, nextSaleNumber: true },
      });
      if (!fair.salesOpen) throw new FairError(409, "sales_closed", SALE_BLOCK_MESSAGES.sales_closed);

      // 3. lock pe linii, sortat; 4. recitire după lock
      const itemIds = cart.map((l) => l.inventoryItemId);
      for (const id of itemIds) await lockLine(tx, id);
      if (reservation?.beforeSale) await reservation.beforeSale(tx);
      const ctx = await loadContext(tx, fair, itemIds, now, { excludeReservationId: reservation?.id || null });
      ctx.legacyArtfestFunding = legacyArtfestFunding;

      // 5-6. garda + calculul pe server; orice linie invalidă => nimic nu se scrie
      const { computed, problems, discount } = priceCart(fair, cart, ctx, now, saleDiscount.saleDiscountBps);
      if (problems.length) {
        throw new FairError(409, "cart_not_sellable", "Unele produse nu pot fi vândute.", { problems });
      }
      const { totals } = summarize(computed);
      // reducere peste partea Artfest: doar cu confirmarea explicită a costului (aceeași sumă ca în preview)
      if (totals.artfestCostCents > 0 && !saleDiscount.artfestCostConfirmed) {
        throw new FairError(409, "artfest_cost_unconfirmed", ARTFEST_COST_UNCONFIRMED_MESSAGE, { artfestCostCents: totals.artfestCostCents });
      }

      // numerotare în aceeași tranzacție
      const updatedFair = await tx.artfestFair.update({
        where: { id: fair.id },
        data: { nextSaleNumber: { increment: 1 } },
        select: { nextSaleNumber: true },
      });
      const saleNumber = updatedFair.nextSaleNumber - 1;

      const sale = await tx.artfestFairSale.create({
        data: {
          fairId: fair.id,
          saleNumber,
          receiptReference: receiptReferenceFor(saleNumber, now),
          status: "COMPLETED",
          currency: "RON",
          listCents: totals.listCents,
          discountCents: totals.discountCents,
          totalPaidCents: totals.totalPaidCents,
          commissionCents: totals.commissionCents,
          vendorNetCents: totals.vendorNetCents,
          accessoriesCents: totals.accessoriesCents,
          // reducerea procentuală la casă (Artfest); fără ea, valorile implicite (NULL / 0 / false)
          ...(totals.manualDiscountCents > 0
            ? {
                saleDiscountBps: discount.saleDiscountCents > 0 ? discount.saleDiscountBps : null,
                manualDiscountCents: totals.manualDiscountCents,
                artfestCostConfirmed: totals.artfestCostCents > 0,
              }
            : {}),
          paymentMethod,
          // Artfest încasează integral; împărțirea pe vendor e contabilă (linii / decont)
          cashCents: paymentMethod === "CASH" ? totals.totalPaidCents : null,
          cardCents: paymentMethod === "CARD" ? totals.totalPaidCents : null,
          idempotencyKey: key,
          requestHash,
          soldAt: now,
          createdById: adminId,
          notes,
        },
      });

      for (const c of computed) {
        const line = c.line;
        const saleLine = await tx.artfestFairSaleLine.create({
          data: {
            saleId: sale.id,
            fairId: fair.id,
            inventoryItemId: line.id,
            vendorId: line.vendorId,
            productId: line.productId || null,
            titleSnapshot: line.titleSnapshot,
            variantLabel: line.variantLabel || null,
            variantSnapshot: line.variantSnapshot ?? undefined,
            barcodeSnapshot: line.barcode,
            quantity: c.quantity,
            listUnitPriceCents: c.listUnitPriceCents,
            lineListCents: c.lineListCents,
            lineDiscountCents: c.lineDiscountCents,
            lineGrossCents: c.lineGrossCents,
            effectiveUnitPriceCents: c.effectiveUnitPriceCents,
            commissionBps: c.commissionBps,
            commissionCents: c.commissionCents,
            commissionOnListCents: c.commissionOnListCents,
            vendorNetCents: c.vendorNetCents,
            artfestFundedDiscountCents: c.artfestFundedDiscountCents,
            // „Ambalare și accesorii”: lista exactă + valorile aplicate ACUM (modificările ulterioare
            // ale accesoriilor nu schimbă această vânzare); fără accesorii => NULL / 0, ca înainte
            ...(c.accessoriesCents > 0
              ? { accessoriesSnapshot: c.accessories, accessoriesUnitCents: c.accessoriesUnitCents, accessoriesCents: c.accessoriesCents }
              : {}),
            // regula financiară aplicată ACUM + valorile ei (vânzările vechi păstrează COMMISSION_PERCENT)
            financeRule: c.financeRule,
            ...(c.financeRule === FINANCE_RULES.DECLARED_PLUS_MARKUP || c.financeRule === FINANCE_RULES.DISCOUNTED_COMMISSION
              ? {
                  declaredUnitPriceCents: c.declaredUnitPriceCents,
                  markupBps: c.markupBps,
                  markupUnitCents: c.markupUnitCents,
                  proposedUnitPriceCents: c.proposedUnitPriceCents,
                }
              : {}),
            // reducerea procentuală la casă (Artfest): singura reducere a liniei; vânzătorul = suma de bază
            ...(c.manualDiscount
              ? { manualDiscountScope: c.manualDiscount.scope, manualDiscountBps: c.manualDiscount.bps, manualDiscountCents: c.manualDiscount.cents }
              : {}),
            // regula înscrierii, neschimbată. Sumele de mai sus (preț de listă, reducere, încasat,
            // comision 10%, vendor 90%) sunt recalculate pe server și salvate pentru ambele reguli.
            // COMMISSION: CHECK-ul existent AFSL_pricing_model_chk cere vendorBaseUnitPriceCents NULL
            // și priceSetManually false (fără schimbare de schemă); prețul introdus la casă se vede
            // în sume (reducerea pe linie fără regulă salvată / prețul de listă peste etichetă).
            ...(c.pricingModel === PRICING_MODELS.FAIR_PRICE
              ? {
                  pricingModel: PRICING_MODELS.FAIR_PRICE,
                  vendorBaseUnitPriceCents: c.vendorBaseUnitPriceCents,
                  priceSetManually: c.priceSetManually,
                }
              : {}),
          },
        });

        if (c.discountEntity && c.lineDiscountCents > 0) {
          await tx.artfestFairSaleLineDiscount.create({
            data: { saleLineId: saleLine.id, discountId: c.discountEntity.id, amountCents: c.lineDiscountCents, snapshot: c.discount },
          });
        }

        // stocul scade DOAR acum, după validarea completă a coșului
        const res = await tx.artfestFairInventoryItem.updateMany({
          where: { id: line.id, status: "RECEIVED", saleBlockedAt: null, availableQty: line.availableQty },
          data: { availableQty: { decrement: c.quantity }, soldQty: { increment: c.quantity } },
        });
        if (res.count !== 1) throw new FairError(409, "inventory_conflict", "Stocul s-a modificat între timp. Încearcă din nou.");


        await tx.artfestFairStockMovement.create({
          data: {
            inventoryItemId: line.id,
            fairId: fair.id,
            vendorId: line.vendorId,
            type: "SOLD",
            quantity: c.quantity,
            saleLineId: saleLine.id,
            actorUserId: adminId,
            reason: `Vânzare ${sale.receiptReference}`,
            idempotencyKey: `sale:${sale.id}:${saleLine.id}`,
          },
        });
      }

      if (reservation?.afterSale) await reservation.afterSale(tx, sale.id);
      return sale.id;
    }, TX_OPTIONS);
  } catch (error) {
    // două cereri simultane cu aceeași cheie: a doua lovește unicitatea
    if (error?.code === "P2002") {
      const replayed = await replay();
      if (replayed) return replayed;
    }
    throw error;
  }

  // sumarul zilnic al vendorilor implicați (o notificare / vendor / zi), după commit
  if (!replayedInTx) await notifyVendorsDailySales({ saleId, db });

  return { replayed: replayedInTx, sale: await loadSale(db, saleId) };
}
