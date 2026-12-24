// backend/src/services/artfestFairInventoryService.js
//
// Inventarul Târgului Artfest - partea de vendor (etapa 1):
// linii DRAFT, trimitere (cu rezervarea stocului online), sincronizare preț,
// date pentru etichete. Recepția, vânzarea, decontul și returul NU sunt aici.
//
// Reguli de securitate:
//   - vendorId vine DOAR din sesiune; liniile altui vendor => 404;
//   - doar înscrierile APPROVED pot crea / edita / trimite;
//   - codul de bare, prețul, cantitățile recepționate/vândute, statusul și
//     câmpurile de rezervare online NU vin niciodată din client.
//
// Rezervarea online la SUBMITTED (într-o singură tranzacție, cu
// pg_advisory_xact_lock pe fiecare produs):
//   A. READY cu readyQty urmărit  -> readyQty scade atomic cu suma declarată
//      (SOLD_OUT la 0, ca la checkout); linia: TRANSFERRED;
//   B. unicat                     -> starea anterioară salvată, produsul
//      devine SOLD_OUT online; linia: FORCED_UNAVAILABLE;
//   C. altfel (la comandă / precomandă / stoc neurmărit / epuizat) -> NONE.

import { isMarketplaceEligibleByAdmin, marketplaceStatusSelect } from "../lib/marketplaceVisibility.js";
import crypto from "node:crypto";
import { prisma } from "../db.js";
import { buildConfigurationKey } from "../lib/configurationKey.js";
import {
  ACTIVE_INVENTORY_STATUSES,
  FAIR_TX_OPTIONS,
  FAIR_BARCODE_ALPHABET,
  FAIR_BARCODE_LENGTH,
  FAIR_BARCODE_PREFIX,
  LABEL_INVENTORY_STATUSES,
  MAX_DECLARED_QTY,
} from "../config/artfestFair.js";
import { FairError, ensureFair } from "./artfestFairService.js";
import { lockProductForFair } from "./fairProductLock.js";
import {
  FINAL_PRICE_MESSAGES,
  PRICING_MODELS,
  fairSalePriceCents,
  finalPriceIssues,
  isFairPriceModel,
  labelStateFor,
  parseCents,
  pricingView,
} from "../lib/artfestFairPricing.js";
import {
  MANUAL_TITLE_MAX,
  cleanManualTitle,
  isAllowedManualImageUrl,
  isManualFairItem,
  isValidClientRequestId,
  manualVariantKey,
  parsePriceRonToCents,
} from "../lib/artfestFairManualItem.js";
import { isArtfestOwned, lineCommissionBps } from "../lib/artfestFairOwner.js";
import { accessoriesOf } from "../lib/artfestFairAccessories.js";
import { CORRECTION_REASONS, EMPTY_CORRECTIONS, isFullyNotSent, loadCorrections } from "../lib/fairReceptionCorrections.js";

const TEXT_LIMIT = 2000;

/* ===================== Cod de bare ===================== */

export function generateFairBarcode(randomInt = crypto.randomInt) {
  let code = FAIR_BARCODE_PREFIX;
  for (let i = 0; i < FAIR_BARCODE_LENGTH; i += 1) {
    code += FAIR_BARCODE_ALPHABET[randomInt(FAIR_BARCODE_ALPHABET.length)];
  }
  return code;
}

// afișare pe etichetă: AF-7K3M-9QXT (codul de bare conține AF7K3M9QXT)
export function formatFairBarcode(barcode) {
  const raw = String(barcode || "");
  if (raw.length !== FAIR_BARCODE_PREFIX.length + FAIR_BARCODE_LENGTH) return raw;
  return `${raw.slice(0, 2)}-${raw.slice(2, 6)}-${raw.slice(6)}`;
}

/* ===================== Variante (optionsSchema) ===================== */

function schemaFields(schema) {
  if (Array.isArray(schema)) return schema;
  if (Array.isArray(schema?.fields)) return schema.fields;
  return [];
}

/*
 * Câmpurile de variantă ale produsului: toate câmpurile din optionsSchema
 * (select-uri; personalizarea text/dată/fișier e în customSchema și NU
 * definește variante de inventar). Opțiunile dezactivate sunt excluse.
 */
export function inventoryOptionFields(product) {
  return schemaFields(product?.optionsSchema)
    .map((field) => {
      const key = String(field?.key || "").trim();
      const label = String(field?.label || key).trim();
      if (!key) return null;

      const raw = Array.isArray(field?.options) ? field.options : Array.isArray(field?.values) ? field.values : [];
      const choices = raw
        .map((item) => {
          if (typeof item === "string") {
            const text = item.trim();
            return text ? { value: text, label: text, imageIndex: null } : null;
          }
          if (!item || typeof item !== "object" || item.disabled) return null;
          const value = String(item.value || item.key || item.label || "").trim();
          const optionLabel = String(item.label || item.value || item.key || "").trim();
          if (!value) return null;
          return {
            value,
            label: optionLabel || value,
            imageIndex: Number.isInteger(item.imageIndex) && item.imageIndex >= 0 ? item.imageIndex : null,
          };
        })
        .filter(Boolean);

      if (!choices.length) return null;
      return { key, label, required: field?.required !== false, choices };
    })
    .filter(Boolean);
}

/*
 * Validează opțiunile alese față de optionsSchema și calculează cheia cu
 * ACEEAȘI funcție ca online (buildConfigurationKey; fără personalizare).
 */
export function resolveVariant(product, rawSelected = {}) {
  const fields = inventoryOptionFields(product);
  const input = rawSelected && typeof rawSelected === "object" && !Array.isArray(rawSelected) ? rawSelected : {};
  const errors = {};
  const selected = {};
  const options = [];
  let imageIndex = null;

  const knownKeys = new Set(fields.map((f) => f.key));
  for (const key of Object.keys(input)) {
    if (!knownKeys.has(key)) errors[key] = "Opțiune necunoscută pentru acest produs.";
  }

  for (const field of fields) {
    const value = input[field.key] == null ? "" : String(input[field.key]).trim();
    if (!value) {
      if (field.required) errors[field.key] = `Alege ${field.label.toLowerCase()}.`;
      continue;
    }
    const choice = field.choices.find((c) => c.value === value);
    if (!choice) {
      errors[field.key] = `Valoare invalidă pentru ${field.label.toLowerCase()}.`;
      continue;
    }
    selected[field.key] = choice.value;
    options.push({ key: field.key, label: field.label, value: choice.value, valueLabel: choice.label });
    if (imageIndex === null && choice.imageIndex !== null) imageIndex = choice.imageIndex;
  }

  if (Object.keys(errors).length) {
    throw new FairError(400, "invalid_variant", "Varianta aleasă nu este validă.", { fields: errors });
  }

  return {
    variantKey: buildConfigurationKey(selected, {}, {}),
    variantLabel: options.length ? options.map((o) => `${o.label}: ${o.valueLabel}`).join(" · ").slice(0, 200) : null,
    variantSnapshot: options.length ? { options } : null,
    selectedOptions: selected,
    imageIndex,
  };
}

/* ===================== Context vendor ===================== */

function deadlinePassed(fair, now) {
  return Boolean(fair?.inventoryDeadlineAt) && now >= new Date(fair.inventoryDeadlineAt);
}

function fairEnded(fair, now) {
  return Boolean(fair?.endsAt) && now > new Date(fair.endsAt);
}

async function loadContext(db, vendorId, now) {
  const fair = await ensureFair(db);
  const fullFair = await db.artfestFair.findUnique({
    where: { id: fair.id },
    select: { id: true, key: true, title: true, inventoryDeadlineAt: true, endsAt: true, startsAt: true, commissionBps: true },
  });
  const registration = await db.artfestFairRegistration.findUnique({
    where: { fairId_vendorId: { fairId: fair.id, vendorId } },
    select: { id: true, status: true, vendorId: true },
  });

  const approved = registration?.status === "APPROVED";
  // participare anulată: inventarul rămâne vizibil, doar pentru citire
  const cancelled = registration?.status === "CANCELLED";
  const locked = deadlinePassed(fullFair, now) || fairEnded(fullFair, now);

  return { fair: fullFair, registration, approved, cancelled, canEdit: approved && !locked, deadlinePassed: locked };
}

function requireEditable(ctx) {
  if (!ctx.registration || !ctx.approved) {
    throw new FairError(403, "registration_not_approved", "Inventarul este disponibil doar pentru înscrierile aprobate.");
  }
  if (!ctx.canEdit) {
    throw new FairError(409, "inventory_locked", "Termenul pentru inventarul târgului a trecut. Inventarul nu mai poate fi modificat.");
  }
}

async function vendorServiceMap(db, vendorId) {
  const services = await db.vendorService.findMany({
    where: { vendorId },
    select: { id: true, title: true, ...marketplaceStatusSelect(), profile: { select: { displayName: true } } },
  });
  return new Map(services.map((s) => [s.id, s]));
}

const PRODUCT_SELECT = {
  id: true,
  serviceId: true,
  title: true,
  images: true,
  priceCents: true,
  currency: true,
  isActive: true,
  isHidden: true,
  moderationStatus: true,
  orderMode: true,
  availability: true,
  readyQty: true,
  stockScope: true,
  optionsSchema: true,
  limitedEditionOf: true,
  limitedEditionNumber: true,
};

function isEligibleProduct(product, services) {
  return Boolean(
    product &&
      services.has(product.serviceId) &&
      // produse NOI la Târg: doar din magazinele eligibile marketplace (inventarul existent nu e afectat)
      isMarketplaceEligibleByAdmin(services.get(product.serviceId)) &&
      product.isActive === true &&
      product.isHidden !== true &&
      product.moderationStatus === "APPROVED" &&
      Number(product.priceCents) > 0 &&
      product.orderMode !== "QUOTE_ONLY" &&
      // stocul pe variante: Târgul nu poate încă identifica varianta de stoc
      product.stockScope !== "VARIANT"
  );
}

async function loadOwnedProduct(db, vendorId, productId) {
  const services = await vendorServiceMap(db, vendorId);
  const product = await db.product.findUnique({ where: { id: String(productId || "") }, select: PRODUCT_SELECT });
  if (!product || !services.has(product.serviceId)) {
    throw new FairError(404, "product_not_found", "Produsul nu a fost găsit.");
  }
  if (product.stockScope === "VARIANT") {
    throw new FairError(
      400,
      "variant_stock_not_supported",
      "Produsele cu stoc pe variante nu pot fi încă trimise la Târg."
    );
  }
  if (!isEligibleProduct(product, services)) {
    throw new FairError(
      400,
      "product_not_eligible",
      "Produsul trebuie să fie activ, vizibil, aprobat, cu preț și să nu fie doar la cerere de ofertă."
    );
  }
  return { product, services };
}

/* ===================== Serializare ===================== */

// eticheta: prețul de vânzare actual (prețul final salvat de Admin, altfel prețul declarat)
const labelState = labelStateFor;

function plural(n, one, many) {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/*
 * Rezultatul recepției, așa cum îl vede vendorul (doar citire). Motivele
 * refuzului / deteriorării și fotografiile vin din jurnalul de stoc;
 * notițele interne ale Artfest NU sunt expuse.
 */
function receptionFor(item, movements = [], corrections = EMPTY_CORRECTIONS) {
  // după retur (CLOSED) vânzătorul vede în continuare corecțiile făcute
  const corrected = item.status === "CLOSED" && corrections.entries.some((c) => !c.undone);
  if (item.status !== "RECEIVED" && item.status !== "REJECTED" && !corrected) return null;

  const pick = (type) =>
    movements
      // o deteriorare marcată din greșeală și anulată nu se mai afișează
      .filter((m) => m.type === type && !corrections.undoneMovementIds.has(m.id))
      .map((m) => ({ quantity: m.quantity, reason: m.reason || null, photoUrls: m.photoUrls || [], at: m.createdAt }));

  const delta = item.receivedQty + item.rejectedQty - item.declaredQty;
  const messages = [
    `Ai declarat ${plural(item.declaredQty, "bucată", "bucăți")}. Artfest a recepționat ${item.receivedQty}.`,
  ];
  const rejections = pick("REJECTED");
  for (const r of rejections) {
    messages.push(`${plural(r.quantity, "produs a fost refuzat", "produse au fost refuzate")}: ${r.reason}.`);
  }
  if (corrections.notSentQty > 0) {
    messages.push(`${plural(corrections.notSentQty, "produs a fost marcat ca netrimis", "produse au fost marcate ca netrimise")} la verificarea recepției.`);
  }
  const damages = pick("DAMAGED");
  for (const d of damages) {
    const detail = d.reason && d.reason !== CORRECTION_REASONS.DAMAGED ? `: ${d.reason}` : "";
    messages.push(`${plural(d.quantity, "produs a fost marcat deteriorat", "produse au fost marcate deteriorate")}${detail}.`);
  }
  if (delta < 0) messages.push(delta === -1 ? "Lipsește 1 bucată față de cantitatea declarată." : `Lipsesc ${-delta} bucăți față de cantitatea declarată.`);
  if (delta > 0) messages.push(delta === 1 ? "Ai trimis 1 bucată în plus față de cantitatea declarată." : `Ai trimis ${delta} bucăți în plus față de cantitatea declarată.`);

  return {
    declaredQty: item.declaredQty,
    receivedQty: item.receivedQty,
    rejectedQty: item.rejectedQty,
    damagedQty: item.damagedQty,
    notSentQty: corrections.notSentQty,
    // corecțiile active; observațiile interne și administratorul NU se trimit vânzătorului
    corrections: corrections.entries
      .filter((c) => !c.undone)
      .map((c) => ({ reason: c.reason, reasonLabel: c.reasonLabel, quantity: c.quantity, at: c.createdAt })),
    difference: delta,
    receivedAt: item.receivedAt || null,
    rejections,
    damages,
    messages,
  };
}

/*
 * Situația fizică a liniei, pentru vendor (mai ales după anularea participării):
 *   CANCELLED          linia a fost anulată (nu a plecat sau a fost oprită);
 *   IN_TRANSIT         trimisă, încă nerecepționată de Artfest;
 *   RETURN_IN_PROGRESS există un retur expediat / predat, neconfirmat încă;
 *   AT_ARTFEST         bucăți încă la Artfest (în stoc, refuzate sau deteriorate, nereturnate);
 *   NOT_SENT           nicio bucată nu a ajuns la Artfest (corecție de recepție);
 *   RETURNED           nimic nu mai e la Artfest, returul a fost confirmat.
 */
export function lineSituation(item, { openReturnQty = 0 } = {}) {
  if (item.status === "CANCELLED" || item.status === "DRAFT") return "CANCELLED";
  if (item.status === "SUBMITTED") return "IN_TRANSIT";
  if (openReturnQty > 0) return "RETURN_IN_PROGRESS";
  if (custodyQty(item) > 0) return "AT_ARTFEST";
  if (isFullyNotSent(item) && !item.rejectedQty) return "NOT_SENT";
  return "RETURNED";
}

// bucăți încă în custodia fizică Artfest: vandabile + refuzate + deteriorate, nereturnate
export function custodyQty(item) {
  return (
    (item.availableQty || 0) +
    Math.max(0, (item.rejectedQty || 0) - (item.rejectedReturnedQty || 0)) +
    Math.max(0, (item.damagedQty || 0) - (item.damagedReturnedQty || 0))
  );
}

// starea rezervării online: reserved / released / restored / none
export function onlineReservationState(item) {
  if (item.onlineReservationMode === "NONE") return "none";
  if (item.onlineRestoredAt || (item.onlineRestoredQty || 0) > 0) return "restored";
  if (item.onlineReleasedAt) return "released";
  return "reserved";
}

// aceleași statusuri ca avizele (NOTE_ITEM_STATUSES din artfestFairDeliveryNoteService)
const NOTE_ELIGIBLE_STATUSES = ["SUBMITTED", "RECEIVED"];

/*
 * Ce poate face vendorul cu cantitatea liniei și, dacă nu poate, de ce
 * (pentru butonul „Modifică cantitatea” / „Solicită modificare”).
 */
function quantityChangeState(item, ctx) {
  if (!ctx.approved) return { mode: "none", reason: null };
  if (item.status === "DRAFT") return ctx.canEdit ? { mode: "edit", reason: null } : { mode: "request", reason: "deadline" };
  if (item.status === "SUBMITTED") {
    if (!ctx.canEdit) return { mode: "request", reason: "deadline" };
    if (item.isUnique || item.onlineReservationMode === "FORCED_UNAVAILABLE") return { mode: "none", reason: "unique" };
    if (item.onlineReleasedAt || item.onlineRestoredAt) return { mode: "request", reason: "reservation_closed" };
    return { mode: "adjust", reason: null };
  }
  if (item.status === "RECEIVED" || item.status === "REJECTED") return { mode: "request", reason: "received" };
  return { mode: "none", reason: null };
}

function serializeItem(item, product, ctx, movements = [], returnInfo = null, issuedQty = 0, corrections = EMPTY_CORRECTIONS) {
  const priceOutOfSync = Boolean(product) && product.priceCents !== item.priceSnapshotCents;
  const reservedOnline = Math.max(0, (item.onlineReservedQty || 0) - (item.onlineReleasedQty || 0));
  const tracked = product && product.readyQty !== null && product.readyQty !== undefined;
  const openReturnQty = returnInfo?.openQty || 0;
  // cantitatea inițială = cea recepționată după recepție, altfel cea declarată
  const afterReception = ["RECEIVED", "REJECTED", "CLOSED"].includes(item.status);
  const initialQty = afterReception ? item.receivedQty || 0 : item.declaredQty;
  const availableQty = afterReception ? item.availableQty || 0 : item.declaredQty;
  const qtyChange = quantityChangeState(item, ctx);

  return {
    id: item.id,
    productId: item.productId,
    isManual: isManualFairItem(item),
    initialQty,
    availableQty,
    totalValueCents: item.priceSnapshotCents * initialQty,
    variantKey: item.variantKey,
    variantLabel: item.variantLabel || null,
    title: item.titleSnapshot,
    storeName: item.storeNameSnapshot || null,
    imageUrl: item.imageUrlSnapshot || null,
    priceCents: item.priceSnapshotCents,
    currency: item.currency,
    currentPriceCents: product ? product.priceCents : null,
    priceOutOfSync,
    canSyncPrice: priceOutOfSync && ctx.canEdit && ["DRAFT", "SUBMITTED"].includes(item.status),
    barcode: item.barcode,
    barcodeDisplay: formatFairBarcode(item.barcode),
    declaredQty: item.declaredQty,
    receivedQty: item.receivedQty,
    soldQty: item.soldQty,
    status: item.status,
    isFragile: item.isFragile,
    isUnique: item.isUnique,
    isLimitedEdition: item.isLimitedEdition,
    canBeRemade: item.canBeRemade,
    handlingInstructions: item.handlingInstructions || null,
    vendorNotes: item.vendorNotes || null,
    submittedAt: item.submittedAt || null,
    label: {
      state: labelState(item),
      generatedAt: item.labelGeneratedAt || null,
      priceCents: item.labelPriceCents ?? null,
    },
    // prețul declarat de vendor + prețul final de vânzare la târg, cu împărțirea 10% / 90%
    // (pricing.vendorNetCents = după comision ȘI după accesoriile Artfest de mai jos)
    pricing: pricingView(item, ctx?.registration?.pricingModel, ctx?.fair?.commissionBps),
    // „Ambalare și accesorii” adăugate de Artfest, PER BUCATĂ: vizibile înainte de vânzare;
    // la vânzare se rețin din suma ta, alături de comision (valorile se salvează pe vânzare)
    accessories: accessoriesOf(item),
    online: {
      mode: item.onlineReservationMode,
      state: onlineReservationState(item),
      reservedQty:
        item.onlineReservationMode === "TRANSFERRED" && onlineReservationState(item) === "reserved" ? reservedOnline : 0,
      releasedQty: item.onlineReleasedAt ? item.onlineReleasedQty || 0 : 0,
      restoredQty: item.onlineRestoredQty || 0,
      forcedUnavailable:
        item.onlineReservationMode === "FORCED_UNAVAILABLE" && !item.onlineReleasedAt && !item.onlineRestoredAt,
      onlineAvailableQty: tracked ? product.readyQty : null,
      productAvailability: product ? product.availability : null,
    },
    reception: receptionFor(item, movements, corrections),
    // cantitățile pentru „Modifică inventarul” și pentru aviz (aceeași regulă ca formularul de aviz)
    quantities: {
      declaredQty: item.declaredQty,
      issuedQty,
      receivedQty: afterReception ? item.receivedQty || 0 : 0,
      availableForNoteQty: NOTE_ELIGIBLE_STATUSES.includes(item.status) ? Math.max(0, item.declaredQty - issuedQty) : 0,
      // minimul la care poate coborî corecția (bucățile deja avizate), cel puțin 1
      minAdjustQty: Math.max(1, issuedQty),
      maxQty: MAX_DECLARED_QTY,
    },
    situation: lineSituation(item, { openReturnQty }),
    // cantitățile fizice, pentru vizualizarea după anulare / la retur
    physical: {
      availableQty: item.availableQty || 0,
      rejectedPendingReturnQty: Math.max(0, (item.rejectedQty || 0) - (item.rejectedReturnedQty || 0)),
      damagedPendingReturnQty: Math.max(0, (item.damagedQty || 0) - (item.damagedReturnedQty || 0)),
      damagedReturnedQty: item.damagedReturnedQty || 0,
      returnInProgressQty: openReturnQty,
      returnedQty: (item.returnedQty || 0) + (item.rejectedReturnedQty || 0) + (item.damagedReturnedQty || 0) - openReturnQty,
      vendorConfirmedQty: item.vendorReturnReceivedQty ?? null,
    },
    actions: {
      canEdit: ctx.canEdit && item.status === "DRAFT",
      canRemove: ctx.canEdit && item.status === "DRAFT",
      // trimisă dar nerecepționată: anularea eliberează rezervarea online
      canCancel: ctx.canEdit && item.status === "SUBMITTED",
      // trimisă, nerecepționată, în termen: corecție controlată a cantității
      canAdjustQty: qtyChange.mode === "adjust",
      // „edit” | „adjust” | „request” (doar prin Artfest) | „none”; reason: deadline | received | unique | reservation_closed
      qtyChange,
      // participare anulată: fără etichete (inventarul e doar pentru citire)
      canPrintLabel: ctx.approved !== false && LABEL_INVENTORY_STATUSES.includes(item.status),
    },
  };
}

// contextul vendorului (înscriere, termen) - folosit și de anularea liniilor trimise
export async function getVendorInventoryContext({ vendorId, db = prisma, now = new Date() }) {
  return loadContext(db, vendorId, now);
}

async function itemsWithProducts(db, items) {
  const productIds = [...new Set(items.map((i) => i.productId).filter(Boolean))];
  const products = productIds.length
    ? await db.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, priceCents: true, readyQty: true, availability: true },
      })
    : [];
  return new Map(products.map((p) => [p.id, p]));
}

/* ===================== Listare ===================== */

// bucăți în retururi expediate / predate și încă neconfirmate de vendor, per linie
export async function openReturnQtyByItem(db, itemIds) {
  const map = new Map();
  if (!itemIds.length) return map;
  const lines = await db.artfestFairReturnLine.findMany({ where: { inventoryItemId: { in: itemIds } } });
  if (!lines.length) return map;
  const returns = await db.artfestFairReturn.findMany({
    where: { id: { in: [...new Set(lines.map((l) => l.returnId))] }, status: "SHIPPED" },
    select: { id: true },
  });
  const shipped = new Set(returns.map((r) => r.id));
  for (const line of lines) {
    if (!shipped.has(line.returnId)) continue;
    map.set(line.inventoryItemId, (map.get(line.inventoryItemId) || 0) + line.qtyFromStock + line.qtyRejected + (line.qtyDamaged || 0));
  }
  return map;
}

/*
 * Bucăți deja trecute pe avize EMISE (cele anulate nu contează), per linie de inventar.
 * Aceeași regulă ca issuedQtyByItem din artfestFairDeliveryNoteService (avizul calculează
 * cantitatea disponibilă ca declaredQty - issued).
 */
export async function issuedNoteQtyByItem(db, registrationId, itemIds) {
  const map = new Map();
  if (!itemIds.length) return map;
  const notes = await db.artfestFairDeliveryNote.findMany({
    where: { registrationId, status: "ISSUED" },
    select: { id: true },
  });
  if (!notes.length) return map;
  const lines = await db.artfestFairDeliveryNoteLine.findMany({
    where: { noteId: { in: notes.map((n) => n.id) }, inventoryItemId: { in: itemIds } },
    select: { inventoryItemId: true, quantity: true },
  });
  for (const line of lines) map.set(line.inventoryItemId, (map.get(line.inventoryItemId) || 0) + line.quantity);
  return map;
}

export async function listInventory({ vendorId, db = prisma, now = new Date() }) {
  const ctx = await loadContext(db, vendorId, now);

  const base = {
    fair: {
      key: ctx.fair.key,
      title: ctx.fair.title,
      inventoryDeadlineAt: ctx.fair.inventoryDeadlineAt || null,
      endsAt: ctx.fair.endsAt || null,
    },
    registrationStatus: ctx.registration?.status || null,
    approved: ctx.approved,
    cancelled: ctx.cancelled,
    // participare anulată => doar citire
    readOnly: !ctx.approved,
    canEdit: ctx.canEdit,
    deadlinePassed: ctx.deadlinePassed,
  };

  if (!ctx.registration || (!ctx.approved && !ctx.cancelled)) return { ...base, items: [], summary: null };

  const items = await db.artfestFairInventoryItem.findMany({
    // după anulare se văd și liniile anulate (cu situația lor)
    where: ctx.cancelled
      ? { registrationId: ctx.registration.id, vendorId }
      : { registrationId: ctx.registration.id, vendorId, status: { not: "CANCELLED" } },
    orderBy: { createdAt: "asc" },
  });
  const products = await itemsWithProducts(db, items);
  const receivedIds = items.filter((i) => ["RECEIVED", "REJECTED", "CLOSED"].includes(i.status)).map((i) => i.id);
  const movements = receivedIds.length
    ? await db.artfestFairStockMovement.findMany({
        where: { inventoryItemId: { in: receivedIds }, type: { in: ["REJECTED", "DAMAGED"] } },
        orderBy: { createdAt: "asc" },
        select: { id: true, inventoryItemId: true, type: true, quantity: true, reason: true, photoUrls: true, createdAt: true },
      })
    : [];
  const returnInfo = await openReturnQtyByItem(db, receivedIds);
  const corrections = await loadCorrections(db, receivedIds);
  const issuedInfo = await issuedNoteQtyByItem(db, ctx.registration.id, items.map((i) => i.id));
  const serialized = items.map((item) =>
    serializeItem(
      item,
      products.get(item.productId),
      ctx,
      movements.filter((m) => m.inventoryItemId === item.id),
      { openQty: returnInfo.get(item.id) || 0 },
      issuedInfo.get(item.id) || 0,
      corrections.get(item.id)
    )
  );

  return {
    ...base,
    items: serialized,
    summary: {
      lines: serialized.length,
      draftLines: serialized.filter((i) => i.status === "DRAFT").length,
      declaredUnits: serialized.reduce((sum, i) => sum + i.declaredQty, 0),
      outdatedLabels: serialized.filter((i) => i.label.state === "outdated").length,
      priceOutOfSync: serialized.filter((i) => i.priceOutOfSync).length,
    },
  };
}

export async function listEligibleProducts({ vendorId, db = prisma }) {
  const services = await vendorServiceMap(db, vendorId);
  if (!services.size) return [];

  const eligibleServiceIds = [...services.values()].filter((s) => isMarketplaceEligibleByAdmin(s)).map((s) => s.id);
  if (!eligibleServiceIds.length) return [];

  const products = await db.product.findMany({
    where: {
      serviceId: { in: eligibleServiceIds },
      isActive: true,
      isHidden: false,
      moderationStatus: "APPROVED",
      priceCents: { gt: 0 },
      orderMode: { not: "QUOTE_ONLY" },
      // stocul pe variante: Târgul nu poate încă identifica varianta de stoc
      stockScope: { not: "VARIANT" },
    },
    orderBy: { title: "asc" },
    select: PRODUCT_SELECT,
  });

  return products.map((product) => ({
    id: product.id,
    title: product.title,
    imageUrl: Array.isArray(product.images) ? product.images[0] || null : null,
    priceCents: product.priceCents,
    currency: product.currency || "RON",
    availability: product.availability,
    readyQty: product.readyQty,
    isLimitedEdition: product.limitedEditionOf != null || product.limitedEditionNumber != null,
    options: inventoryOptionFields(product).map((f) => ({
      key: f.key,
      label: f.label,
      required: f.required,
      choices: f.choices.map((c) => ({ value: c.value, label: c.label })),
    })),
  }));
}

/* ===================== Câmpurile editabile de vendor ===================== */

function cleanOptionalText(value, field) {
  if (value === undefined) return undefined;
  const text = String(value ?? "").trim();
  if (text.length > TEXT_LIMIT) {
    throw new FairError(400, "invalid_inventory_item", "Verifică datele liniei.", {
      fields: { [field]: `Maximum ${TEXT_LIMIT} de caractere.` },
    });
  }
  return text || null;
}

/*
 * Doar câmpurile pe care vendorul le poate seta. Orice alt câmp din body
 * (barcode, preț, cantități recepționate, status, rezervare) e ignorat.
 */
function pickVendorFields(body = {}, { partial = false } = {}) {
  const out = {};
  const fields = {};

  if (!partial || body.declaredQty !== undefined) {
    const qty = Number(body.declaredQty);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_DECLARED_QTY) {
      fields.declaredQty = `Cantitatea trebuie să fie un număr întreg între 1 și ${MAX_DECLARED_QTY}.`;
    } else {
      out.declaredQty = qty;
    }
  }

  for (const flag of ["isFragile", "isUnique", "isLimitedEdition", "canBeRemade"]) {
    if (body[flag] !== undefined) out[flag] = body[flag] === true;
  }

  const handling = cleanOptionalText(body.handlingInstructions, "handlingInstructions");
  if (handling !== undefined) out.handlingInstructions = handling;
  const notes = cleanOptionalText(body.vendorNotes, "vendorNotes");
  if (notes !== undefined) out.vendorNotes = notes;

  if (Object.keys(fields).length) {
    throw new FairError(400, "invalid_inventory_item", "Verifică datele liniei.", { fields });
  }
  return out;
}

function assertUniqueRules(next) {
  if (next.isUnique && next.declaredQty !== 1) {
    throw new FairError(400, "invalid_inventory_item", "Un produs unicat are cantitatea 1.", {
      fields: { declaredQty: "Un produs unicat are cantitatea 1." },
    });
  }
  if (next.isUnique && next.canBeRemade) {
    throw new FairError(400, "invalid_inventory_item", "Un produs unicat nu poate fi marcat ca refăcibil.", {
      fields: { canBeRemade: "Un produs unicat nu poate fi marcat ca refăcibil." },
    });
  }
}

// unicatul ocupă singur produsul în inventarul vendorului
async function assertNoUniqueConflict(db, registrationId, productId, isUnique, excludeId = null) {
  const others = await db.artfestFairInventoryItem.findMany({
    where: {
      registrationId,
      productId,
      status: { not: "CANCELLED" },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true, isUnique: true },
  });
  if (others.length && (isUnique || others.some((o) => o.isUnique))) {
    throw new FairError(
      409,
      "unique_product_conflict",
      "Un produs unicat poate apărea o singură dată în inventar, fără alte variante."
    );
  }
}

async function writeEvent(db, item, type, { before = null, after = null, note = null, actorUserId = null } = {}) {
  await db.artfestFairInventoryEvent.create({
    data: {
      inventoryItemId: item.id,
      fairId: item.fairId,
      vendorId: item.vendorId,
      type,
      before,
      after,
      note,
      actorUserId,
    },
  });
}

function storeNameFor(product, services) {
  const service = services.get(product.serviceId);
  return (service?.profile?.displayName || service?.title || "").slice(0, 160) || null;
}

function imageFor(product, imageIndex) {
  const images = Array.isArray(product.images) ? product.images : [];
  if (imageIndex !== null && images[imageIndex]) return images[imageIndex];
  return images[0] || null;
}

async function findOwnedItem(db, vendorId, id) {
  const item = await db.artfestFairInventoryItem.findUnique({ where: { id: String(id || "") } });
  // altă linie decât a vendorului => 404 (nu dezvăluim că există)
  if (!item || item.vendorId !== vendorId) {
    throw new FairError(404, "inventory_item_not_found", "Linia de inventar nu a fost găsită.");
  }
  return item;
}

/* ===================== Adăugare ===================== */

export async function addInventoryItem({ vendorId, userId, body = {}, db = prisma, now = new Date(), randomInt }) {
  const ctx = await loadContext(db, vendorId, now);
  requireEditable(ctx);

  const { product, services } = await loadOwnedProduct(db, vendorId, body.productId);
  const variant = resolveVariant(product, body.selectedOptions);
  const fields = pickVendorFields(body);

  const next = {
    isFragile: false,
    isUnique: false,
    canBeRemade: false,
    isLimitedEdition: product.limitedEditionOf != null || product.limitedEditionNumber != null,
    ...fields,
  };
  assertUniqueRules(next);

  const snapshot = {
    variantKey: variant.variantKey,
    variantLabel: variant.variantLabel,
    variantSnapshot: variant.variantSnapshot,
    titleSnapshot: String(product.title || "").slice(0, 200),
    storeNameSnapshot: storeNameFor(product, services),
    imageUrlSnapshot: imageFor(product, variant.imageIndex),
    priceSnapshotCents: product.priceCents,
    currency: product.currency || "RON",
    priceSyncedAt: now,
  };

  const existing = await db.artfestFairInventoryItem.findUnique({
    where: {
      registrationId_productId_variantKey: {
        registrationId: ctx.registration.id,
        productId: product.id,
        variantKey: variant.variantKey,
      },
    },
  });

  if (existing && existing.status !== "CANCELLED") {
    throw new FairError(409, "duplicate_variant", "Această variantă este deja în inventar. Modifică linia existentă.");
  }

  await assertNoUniqueConflict(db, ctx.registration.id, product.id, next.isUnique, existing?.id || null);

  // linie anulată anterior pentru aceeași variantă => o reactivăm (codul de bare rămâne)
  if (existing) {
    const reactivated = await db.artfestFairInventoryItem.update({
      where: { id: existing.id },
      data: {
        ...snapshot,
        ...next,
        status: "DRAFT",
        cancelledAt: null,
        submittedAt: null,
        handlingInstructions: next.handlingInstructions ?? null,
        vendorNotes: next.vendorNotes ?? null,
        // rezervarea online anterioară a fost eliberată la anulare; linia pornește curat
        onlineReservationMode: "NONE",
        onlineReservedAt: null,
        onlineReservedQty: 0,
        onlineReleasedQty: 0,
        onlineReleasedAt: null,
        onlinePrevAvailability: null,
        onlinePrevReadyQty: null,
        onlineDeferredRestoreQty: 0,
      },
    });
    await writeEvent(db, reactivated, "CREATED", { after: { declaredQty: reactivated.declaredQty }, note: "reactivated", actorUserId: userId });
    const products = await itemsWithProducts(db, [reactivated]);
    return serializeItem(reactivated, products.get(reactivated.productId), ctx);
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const barcode = generateFairBarcode(randomInt);
    try {
      const created = await db.artfestFairInventoryItem.create({
        data: {
          fairId: ctx.fair.id,
          registrationId: ctx.registration.id,
          vendorId,
          productId: product.id,
          barcode,
          status: "DRAFT",
          ...snapshot,
          ...next,
        },
      });
      await writeEvent(db, created, "CREATED", {
        after: { declaredQty: created.declaredQty, variantKey: created.variantKey, barcode },
        actorUserId: userId,
      });
      const products = await itemsWithProducts(db, [created]);
      return serializeItem(created, products.get(created.productId), ctx);
    } catch (error) {
      if (error?.code !== "P2002") throw error;
      // coliziune de cod de bare => cod nou; altfel e varianta dublată
      const clash = await db.artfestFairInventoryItem.findUnique({ where: { barcode }, select: { id: true } });
      if (!clash) {
        throw new FairError(409, "duplicate_variant", "Această variantă este deja în inventar. Modifică linia existentă.");
      }
    }
  }

  throw new FairError(500, "barcode_generation_failed", "Nu am putut genera un cod unic. Încearcă din nou.");
}

/* ===================== Produs manual (fără produs în catalog) ===================== */

/*
 * Câmpurile proprii unui produs manual: denumire, preț unitar (lei), fotografie.
 * partial => doar câmpurile prezente în body (editare).
 * imageUrl: string = fotografie nouă (doar upload-ul propriu), null/"" = ștearsă.
 */
function pickManualFields(body = {}, { partial = false, userId, env } = {}) {
  const out = {};
  const fields = {};

  if (!partial || body.title !== undefined) {
    const title = cleanManualTitle(body.title);
    if (!title) fields.title = `Scrie denumirea produsului (maximum ${MANUAL_TITLE_MAX} de caractere).`;
    else out.titleSnapshot = title;
  }

  if (!partial || body.priceRon !== undefined) {
    const cents = parsePriceRonToCents(body.priceRon);
    if (cents === null) fields.priceRon = "Introdu un preț mai mare decât zero (ex. 45 sau 45,50).";
    else out.priceSnapshotCents = cents;
  }

  if (body.imageUrl !== undefined) {
    if (body.imageUrl === null || body.imageUrl === "") {
      out.imageUrlSnapshot = null;
    } else if (isAllowedManualImageUrl(body.imageUrl, userId, env)) {
      out.imageUrlSnapshot = body.imageUrl;
    } else {
      fields.imageUrl = "Fotografia nu este validă. Încarc-o din nou.";
    }
  }

  return { out, fields };
}

function vendorStoreName(services, vendor) {
  for (const service of services.values()) {
    const name = service?.profile?.displayName || service?.title;
    if (name) return String(name).slice(0, 160);
  }
  return vendor?.displayName ? String(vendor.displayName).slice(0, 160) : null;
}

/*
 * Adaugă un produs manual (DRAFT) în inventarul vendorului. Nu creează și
 * nu modifică niciun Product. Idempotent pe clientRequestId: același formular
 * trimis de două ori întoarce aceeași linie (duplicate: true).
 */
export async function addManualInventoryItem({ vendorId, userId, body = {}, db = prisma, now = new Date(), randomInt, env }) {
  const ctx = await loadContext(db, vendorId, now);
  requireEditable(ctx);

  if (!isValidClientRequestId(body.clientRequestId)) {
    throw new FairError(400, "invalid_client_request_id", "Reîncarcă formularul și încearcă din nou.");
  }

  const manual = pickManualFields(body, { userId, env });
  let vendorFields = null;
  try {
    vendorFields = pickVendorFields(body);
  } catch (error) {
    if (error?.code !== "invalid_inventory_item") throw error;
    Object.assign(manual.fields, error.fields || {});
  }
  if (Object.keys(manual.fields).length) {
    throw new FairError(400, "invalid_inventory_item", "Verifică datele produsului.", { fields: manual.fields });
  }

  const next = { isFragile: false, isUnique: false, isLimitedEdition: false, canBeRemade: false, ...vendorFields };
  assertUniqueRules(next);

  const registrationId = ctx.registration.id;
  const variantKey = manualVariantKey(registrationId, body.clientRequestId);
  const services = await vendorServiceMap(db, vendorId);
  const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { id: true, displayName: true } });

  const result = await db.$transaction(async (tx) => {
    // productId NULL nu intră în indexul unic => serializăm noi aceeași cheie
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-manual:${variantKey}`}))`;

    const existing = await tx.artfestFairInventoryItem.findFirst({
      where: { registrationId, vendorId, productId: null, variantKey },
    });
    if (existing) return { item: existing, duplicate: true };

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const barcode = generateFairBarcode(randomInt);
      const clash = await tx.artfestFairInventoryItem.findUnique({ where: { barcode }, select: { id: true } });
      if (clash) continue;
      const created = await tx.artfestFairInventoryItem.create({
        data: {
          fairId: ctx.fair.id,
          registrationId,
          vendorId,
          productId: null,
          barcode,
          status: "DRAFT",
          variantKey,
          variantLabel: null,
          variantSnapshot: null,
          titleSnapshot: manual.out.titleSnapshot,
          storeNameSnapshot: vendorStoreName(services, vendor),
          imageUrlSnapshot: manual.out.imageUrlSnapshot ?? null,
          priceSnapshotCents: manual.out.priceSnapshotCents,
          currency: "RON",
          priceSyncedAt: now,
          ...next,
        },
      });
      await writeEvent(tx, created, "CREATED", {
        after: { declaredQty: created.declaredQty, barcode, manual: true, priceSnapshotCents: created.priceSnapshotCents },
        actorUserId: userId,
      });
      return { item: created, duplicate: false };
    }
    throw new FairError(500, "barcode_generation_failed", "Nu am putut genera un cod unic. Încearcă din nou.");
  }, FAIR_TX_OPTIONS);

  return { item: serializeItem(result.item, null, ctx), duplicate: result.duplicate };
}

/* ===================== Editare / eliminare (DRAFT) ===================== */

export async function updateInventoryItem({ vendorId, userId, id, body = {}, db = prisma, now = new Date(), env }) {
  const ctx = await loadContext(db, vendorId, now);
  requireEditable(ctx);

  const item = await findOwnedItem(db, vendorId, id);
  if (item.status !== "DRAFT") {
    throw new FairError(409, "inventory_item_not_editable", "Doar liniile încă netrimise pot fi modificate.");
  }

  const manualItem = isManualFairItem(item);
  let fields;
  if (manualItem) {
    // produs manual: denumirea, prețul și fotografia sunt ale liniei (nu există produs în catalog)
    const manual = pickManualFields(body, { partial: true, userId, env });
    try {
      fields = { ...pickVendorFields(body, { partial: true }), ...manual.out };
    } catch (error) {
      if (error?.code !== "invalid_inventory_item") throw error;
      Object.assign(manual.fields, error.fields || {});
    }
    if (Object.keys(manual.fields).length) {
      throw new FairError(400, "invalid_inventory_item", "Verifică datele produsului.", { fields: manual.fields });
    }
    if (fields.priceSnapshotCents !== undefined) fields.priceSyncedAt = now;
  } else {
    fields = pickVendorFields(body, { partial: true });
  }
  const next = {
    declaredQty: item.declaredQty,
    isFragile: item.isFragile,
    isUnique: item.isUnique,
    isLimitedEdition: item.isLimitedEdition,
    canBeRemade: item.canBeRemade,
    ...fields,
  };
  assertUniqueRules(next);
  // linia manuală nu are produs comun cu alte linii => fără conflict de unicat
  if (!manualItem && next.isUnique !== item.isUnique) {
    await assertNoUniqueConflict(db, item.registrationId, item.productId, next.isUnique, item.id);
  }

  const updated = await db.artfestFairInventoryItem.update({ where: { id: item.id }, data: fields });
  // jurnalul păstrează valorile vechi/noi (fără data sincronizării prețului)
  const { priceSyncedAt: _syncedAt, ...logged } = fields;
  const before = Object.fromEntries(Object.keys(logged).map((k) => [k, item[k] ?? null]));
  await writeEvent(db, updated, "UPDATED", { before, after: logged, actorUserId: userId });

  const products = await itemsWithProducts(db, [updated]);
  return serializeItem(updated, products.get(updated.productId), ctx);
}

export async function removeInventoryItem({ vendorId, userId, id, db = prisma, now = new Date() }) {
  const ctx = await loadContext(db, vendorId, now);
  requireEditable(ctx);

  const item = await findOwnedItem(db, vendorId, id);
  if (item.status !== "DRAFT") {
    throw new FairError(409, "inventory_item_not_editable", "Doar liniile încă netrimise pot fi eliminate.");
  }

  // păstrăm linia (istoric + codul de bare) ca CANCELLED; nu are rezervare online
  const res = await db.artfestFairInventoryItem.updateMany({
    where: { id: item.id, status: "DRAFT" },
    data: { status: "CANCELLED", cancelledAt: now },
  });
  if (res.count !== 1) {
    throw new FairError(409, "inventory_item_not_editable", "Doar liniile încă netrimise pot fi eliminate.");
  }
  await writeEvent(db, item, "CANCELLED", { before: { status: "DRAFT" }, after: { status: "CANCELLED" }, actorUserId: userId });
  return { ok: true };
}

/* ===================== Preț ===================== */

export async function syncInventoryItemPrice({ vendorId, userId, id, db = prisma, now = new Date() }) {
  const ctx = await loadContext(db, vendorId, now);
  if (!ctx.approved) {
    throw new FairError(403, "registration_not_approved", "Inventarul este disponibil doar pentru înscrierile aprobate.");
  }
  if (!ctx.canEdit) {
    throw new FairError(409, "price_locked", "După termenul de predare prețul de la târg este blocat.");
  }

  const item = await findOwnedItem(db, vendorId, id);
  if (!["DRAFT", "SUBMITTED"].includes(item.status)) {
    throw new FairError(409, "inventory_item_not_editable", "Prețul acestei linii nu mai poate fi sincronizat.");
  }

  const product = item.productId
    ? await db.product.findUnique({ where: { id: item.productId }, select: { id: true, priceCents: true } })
    : null;
  if (!product || !(product.priceCents > 0)) {
    throw new FairError(409, "product_unavailable", "Produsul asociat nu mai este disponibil.");
  }

  let updated = item;
  if (product.priceCents !== item.priceSnapshotCents) {
    updated = await db.artfestFairInventoryItem.update({
      where: { id: item.id },
      data: { priceSnapshotCents: product.priceCents, priceSyncedAt: now },
    });
    await writeEvent(db, updated, "PRICE_SYNCED", {
      before: { priceSnapshotCents: item.priceSnapshotCents },
      after: { priceSnapshotCents: product.priceCents },
      actorUserId: userId,
    });
  }

  const products = await itemsWithProducts(db, [updated]);
  return serializeItem(updated, products.get(updated.productId), ctx);
}

/* ===================== Corectarea cantității unei linii trimise ===================== */

/*
 * Vendorul corectează cantitatea declarată a unei linii SUBMITTED (încă nerecepționate),
 * în termenul inventarului. Totul într-o singură tranzacție, cu aceleași lock-uri ca
 * trimiterea / anularea / emiterea avizelor (ordine fixă => fără deadlock):
 *   înscriere (artfest-fair-submit) -> produs -> linie -> avizele vendorului.
 *
 * Reguli:
 *   - doar liniile SUBMITTED, cu rezervarea online încă deschisă (neeliberată / nerestaurată);
 *   - unicat: cantitatea rămâne 1;
 *   - noua cantitate >= bucățile deja trecute pe avize EMISE (avizele anulate nu contează);
 *   - prețul, varianta, codul de bare și avizele emise NU se ating;
 *   - stoc online (doar produse din catalog), aplicat DOAR pe diferență:
 *       majorare: aceeași regulă ca la trimitere - produs READY cu stoc urmărit => diferența
 *         se scade atomic din readyQty (refuz dacă nu ajunge); altfel nicio rezervare;
 *       diminuare: bucățile rezervate peste noua cantitate revin în stocul online
 *         (aceeași regulă ca la anulare);
 *   - expectedDeclaredQty (cantitatea văzută de vendor) protejează de scrieri concurente;
 *     o cerere repetată cu aceeași țintă nu mai schimbă nimic (idempotent pe valoare);
 *   - istoric: UPDATED (+ ONLINE_STOCK_RESERVED / ONLINE_STOCK_RELEASED / ONLINE_RESTORE_SKIPPED).
 */
export async function adjustSubmittedQuantity({ vendorId, userId, id, body = {}, db = prisma, now = new Date() }) {
  const ctx = await loadContext(db, vendorId, now);
  requireEditable(ctx);

  const targetQty = Number(body.declaredQty);
  if (!Number.isInteger(targetQty) || targetQty < 1 || targetQty > MAX_DECLARED_QTY) {
    throw new FairError(400, "invalid_inventory_item", "Verifică cantitatea.", {
      fields: { declaredQty: `Cantitatea trebuie să fie un număr întreg între 1 și ${MAX_DECLARED_QTY}.` },
    });
  }
  const expectedQty = Number(body.expectedDeclaredQty);
  if (!Number.isInteger(expectedQty) || expectedQty < 1) {
    throw new FairError(400, "expected_qty_required", "Reîncarcă pagina și încearcă din nou.");
  }

  const existing = await findOwnedItem(db, vendorId, id);
  const services = await vendorServiceMap(db, vendorId);

  const result = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-submit:${existing.registrationId}`}))`;
    if (existing.productId) await lockProductForFair(tx, existing.productId);
    // aceeași cheie ca lockLine din artfestFairReceptionService (recepție / anulare linie)
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-line:${existing.id}`}))`;
    // aceeași cheie ca emiterea / anularea avizelor: cantitatea avizată nu se schimbă între timp
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-delivery-note:${vendorId}`}))`;

    const registration = await tx.artfestFairRegistration.findUnique({
      where: { id: existing.registrationId },
      select: { status: true },
    });
    if (registration?.status !== "APPROVED") {
      throw new FairError(403, "registration_not_approved", "Inventarul este disponibil doar pentru înscrierile aprobate.");
    }

    const line = await tx.artfestFairInventoryItem.findUnique({ where: { id: existing.id } });
    if (!line || line.vendorId !== vendorId) {
      throw new FairError(404, "inventory_item_not_found", "Linia de inventar nu a fost găsită.");
    }
    if (line.status !== "SUBMITTED") {
      throw new FairError(
        409,
        "inventory_item_not_adjustable",
        line.status === "RECEIVED" || line.status === "REJECTED"
          ? "Produsul a fost deja recepționat de Artfest. Cantitatea recepționată nu se mai poate modifica; pentru bucăți suplimentare, contactează Artfest."
          : line.status === "DRAFT"
            ? "Produsul nu a fost încă trimis. Modifică-l cu „Editează”."
            : "Cantitatea acestei linii nu se mai poate modifica.",
        { currentStatus: line.status }
      );
    }
    if (line.onlineReleasedAt || line.onlineRestoredAt || (line.onlineReleasedQty || 0) > 0) {
      throw new FairError(409, "inventory_item_not_adjustable", "Rezervarea online a acestei linii a fost deja închisă. Contactează Artfest.");
    }
    if (line.declaredQty === targetQty) {
      return { line, changed: false, from: targetQty, onlineDelta: 0 };
    }
    if (line.declaredQty !== expectedQty) {
      throw new FairError(
        409,
        "inventory_changed",
        `Cantitatea a fost modificată între timp (acum ${line.declaredQty} buc.). Reîncarcă și încearcă din nou.`,
        { currentQty: line.declaredQty }
      );
    }
    if (line.isUnique || line.onlineReservationMode === "FORCED_UNAVAILABLE") {
      throw new FairError(409, "unique_quantity_fixed", "Un produs unicat are întotdeauna cantitatea 1.", {
        fields: { declaredQty: "Un produs unicat are cantitatea 1." },
      });
    }

    // bucățile deja trecute pe avize emise (cele anulate nu contează)
    const issued = (await issuedNoteQtyByItem(tx, line.registrationId, [line.id])).get(line.id) || 0;
    if (targetQty < issued) {
      throw new FairError(
        409,
        "below_issued_quantity",
        `Ai deja ${plural(issued, "bucată", "bucăți")} pe avize emise. Cantitatea nu poate fi mai mică de ${issued}. Pentru mai puțin, anulează întâi avizul.`,
        { issuedQty: issued, fields: { declaredQty: `Minimum ${issued} (bucăți deja avizate).` } }
      );
    }

    const delta = targetQty - line.declaredQty;
    const reservedOpen = line.onlineReservationMode === "TRANSFERRED" ? Math.max(0, line.onlineReservedQty || 0) : 0;
    const lineData = { declaredQty: targetQty };
    let onlineDelta = 0; // > 0: luat din stocul online; < 0: redat stocului online

    if (line.productId && delta > 0) {
      const product = await tx.product.findUnique({ where: { id: line.productId }, select: PRODUCT_SELECT });
      if (!isEligibleProduct(product, services)) {
        throw new FairError(
          409,
          "product_not_eligible",
          "Produsul nu mai îndeplinește condițiile pentru târg (activ, vizibil, aprobat, cu preț). Cantitatea nu poate fi mărită."
        );
      }
      // aceeași regulă ca la trimitere: doar produsele READY cu stoc urmărit se rezervă
      if (product.availability === "READY" && product.readyQty !== null && product.readyQty !== undefined) {
        const nextQty = product.readyQty - delta;
        const res = await tx.product.updateMany({
          where: { id: product.id, availability: "READY", readyQty: { gte: delta }, stockScope: { not: "VARIANT" } },
          data: { readyQty: { decrement: delta }, availability: nextQty <= 0 ? "SOLD_OUT" : "READY" },
        });
        if (res.count !== 1) {
          throw new FairError(
            409,
            "insufficient_online_stock",
            `Pentru „${product.title}” mai ai ${Math.max(0, product.readyQty)} bucăți în stocul online, iar majorarea cere încă ${delta}. Mărește stocul produsului sau alege o cantitate mai mică.`,
            { productId: product.id, available: product.readyQty, requested: delta }
          );
        }
        onlineDelta = delta;
        lineData.onlineReservationMode = "TRANSFERRED";
        lineData.onlineReservedQty = reservedOpen + delta;
        if (!line.onlineReservedAt) lineData.onlineReservedAt = now;
        await writeEvent(tx, line, "ONLINE_STOCK_RESERVED", {
          before: { readyQty: product.readyQty, availability: product.availability, reservedQty: reservedOpen },
          after: { readyQty: nextQty, availability: nextQty <= 0 ? "SOLD_OUT" : "READY", mode: "TRANSFERRED", reservedQty: reservedOpen + delta },
          note: "quantity_increase",
          actorUserId: userId,
        });
      }
    } else if (line.productId && delta < 0 && reservedOpen > targetQty) {
      // bucățile rezervate peste noua cantitate revin online (regula de la anulare)
      const excess = reservedOpen - targetQty;
      const product = await tx.product.findUnique({ where: { id: line.productId }, select: { id: true, readyQty: true, availability: true } });
      const res = product
        ? await tx.product.updateMany({
            where: { id: product.id, readyQty: { not: null }, availability: { in: ["READY", "SOLD_OUT"] }, stockScope: { not: "VARIANT" } },
            data: { readyQty: { increment: excess }, availability: "READY" },
          })
        : { count: 0 };
      lineData.onlineReservedQty = targetQty;
      if (res.count === 1) {
        onlineDelta = -excess;
        await writeEvent(tx, line, "ONLINE_STOCK_RELEASED", {
          before: { readyQty: product.readyQty, availability: product.availability, reservedQty: reservedOpen },
          after: { readyQty: product.readyQty + excess, availability: "READY", releasedQty: excess, reservedQty: targetQty },
          note: "quantity_decrease",
          actorUserId: userId,
        });
      } else {
        await writeEvent(tx, line, "ONLINE_RESTORE_SKIPPED", {
          before: product ? { readyQty: product.readyQty, availability: product.availability } : null,
          after: { releasedQty: excess, reservedQty: targetQty },
          note: product ? "quantity_decrease:product_no_longer_stock_tracked" : "quantity_decrease:product_deleted",
          actorUserId: userId,
        });
      }
    }

    // scriere condiționată: linia e încă SUBMITTED, cu exact cantitatea citită
    const res = await tx.artfestFairInventoryItem.updateMany({
      where: { id: line.id, status: "SUBMITTED", declaredQty: line.declaredQty },
      data: lineData,
    });
    if (res.count !== 1) {
      throw new FairError(409, "inventory_changed", "Linia a fost modificată între timp. Reîncarcă pagina.");
    }
    const updated = await tx.artfestFairInventoryItem.findUnique({ where: { id: line.id } });
    await writeEvent(tx, updated, "UPDATED", {
      before: { declaredQty: line.declaredQty, onlineReservedQty: line.onlineReservedQty || 0 },
      after: { declaredQty: targetQty, onlineReservedQty: updated.onlineReservedQty || 0, onlineDelta, issuedQty: issued },
      note: "submitted_quantity_corrected",
      actorUserId: userId,
    });
    return { line: updated, changed: true, from: line.declaredQty, onlineDelta };
  }, FAIR_TX_OPTIONS);

  const products = await itemsWithProducts(db, [result.line]);
  const issuedMap = await issuedNoteQtyByItem(db, result.line.registrationId, [result.line.id]);
  return {
    item: serializeItem(result.line, products.get(result.line.productId), ctx, [], null, issuedMap.get(result.line.id) || 0),
    changed: result.changed,
    fromQty: result.from,
    toQty: result.line.declaredQty,
    onlineDelta: result.onlineDelta,
  };
}

/* ===================== Trimitere + rezervare online ===================== */

export async function submitInventory({ vendorId, userId, db = prisma, now = new Date() }) {
  const ctx = await loadContext(db, vendorId, now);
  requireEditable(ctx);

  const submittedIds = await submitDraftLines({ db, registrationId: ctx.registration.id, vendorId, userId, now });

  return { submitted: submittedIds.length, ...(await listInventory({ vendorId, db, now })) };
}

/*
 * Trimiterea propriu-zisă: DOAR liniile DRAFT ale înscrierii (citite și revendicate
 * cu status "DRAFT"); liniile SUBMITTED / RECEIVED nu sunt citite și nu sunt modificate.
 * Folosită de vendor (submitInventory, în termen) și de Admin (adminSubmitDraftInventory).
 *   - onBehalfOf: true => evenimentele SUBMITTED poartă nota „trimis de Admin”;
 *   - expected: { lines, qty } confirmate de Admin; dacă liniile DRAFT s-au schimbat
 *     între timp, nu se trimite nimic (409).
 */
async function submitDraftLines({ db, registrationId, vendorId, userId, now, onBehalfOf = false, expected = null, onlyLineIds = null }) {
  const services = await vendorServiceMap(db, vendorId);
  const submittedNote = onBehalfOf ? "Trimis de Admin în numele participantului" : null;

  return db.$transaction(async (tx) => {
    // două trimiteri simultane ale aceluiași vendor se serializează; anularea participării ia același lock
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-submit:${registrationId}`}))`;

    // statusul se reverifică sub lock: o anulare concurentă nu poate fi urmată de rezervări noi
    const current = await tx.artfestFairRegistration.findUnique({ where: { id: registrationId }, select: { status: true } });
    if (current?.status !== "APPROVED") {
      throw new FairError(403, "registration_not_approved", "Inventarul este disponibil doar pentru înscrierile aprobate.");
    }

    const lines = await tx.artfestFairInventoryItem.findMany({
      // onlyLineIds: doar liniile date (ex. produsul manual adăugat de Admin); ciornele vendorului rămân neatinse
      where: { registrationId, vendorId, status: "DRAFT", ...(onlyLineIds ? { id: { in: onlyLineIds } } : {}) },
      orderBy: { createdAt: "asc" },
    });
    if (!lines.length) {
      throw new FairError(409, "nothing_to_submit", "Nu ai linii noi de trimis în inventar.");
    }
    if (expected) {
      const qty = lines.reduce((sum, l) => sum + l.declaredQty, 0);
      if (lines.length !== expected.lines || qty !== expected.qty) {
        throw new FairError(
          409,
          "inventory_changed",
          `Produsele netrimise s-au schimbat între timp (acum ${lines.length} produse, ${qty} bucăți). Reîncarcă și confirmă din nou.`
        );
      }
    }

    // produsele manuale nu au produs în catalog: fără blocare / rezervare online
    const manualLines = lines.filter(isManualFairItem);
    const catalogLines = lines.filter((l) => !isManualFairItem(l));

    const productIds = [...new Set(catalogLines.map((l) => l.productId).filter(Boolean))].sort();
    for (const productId of productIds) await lockProductForFair(tx, productId);

    const products = productIds.length
      ? await tx.product.findMany({ where: { id: { in: productIds } }, select: PRODUCT_SELECT })
      : [];
    const productById = new Map(products.map((p) => [p.id, p]));

    // validare completă înainte de orice scriere
    const problems = [];
    for (const line of manualLines) {
      if (!cleanManualTitle(line.titleSnapshot) || !(line.priceSnapshotCents > 0)) {
        problems.push({ id: line.id, title: line.titleSnapshot, reason: "manual_invalid" });
        continue;
      }
      try {
        assertUniqueRules(line);
      } catch {
        problems.push({ id: line.id, title: line.titleSnapshot, reason: "unique_rules" });
      }
    }
    for (const line of catalogLines) {
      const product = productById.get(line.productId);
      if (!isEligibleProduct(product, services)) {
        problems.push({ id: line.id, title: line.titleSnapshot, reason: "product_not_eligible" });
        continue;
      }
      try {
        const variant = resolveVariant(product, Object.fromEntries((line.variantSnapshot?.options || []).map((o) => [o.key, o.value])));
        if (variant.variantKey !== line.variantKey) throw new Error("variant_changed");
      } catch {
        problems.push({ id: line.id, title: line.titleSnapshot, reason: "variant_invalid" });
      }
      try {
        assertUniqueRules(line);
      } catch {
        problems.push({ id: line.id, title: line.titleSnapshot, reason: "unique_rules" });
      }
    }
    if (problems.length) {
      throw new FairError(
        409,
        "inventory_invalid",
        "Unele produse nu mai pot fi trimise (produs indisponibil sau variantă schimbată). Elimină-le sau corectează-le.",
        { problems }
      );
    }

    // revendicăm liniile (o a doua trimitere nu le mai găsește în DRAFT)
    const lineIds = lines.map((l) => l.id);
    const claimed = await tx.artfestFairInventoryItem.updateMany({
      where: { id: { in: lineIds }, status: "DRAFT" },
      data: { status: "SUBMITTED", submittedAt: now },
    });
    if (claimed.count !== lineIds.length) {
      throw new FairError(409, "inventory_conflict", "Inventarul a fost modificat între timp. Reîncarcă pagina.");
    }

    for (const productId of productIds) {
      const product = productById.get(productId);
      const productLines = lines.filter((l) => l.productId === productId);

      // prețul trimis = prețul curent din Artfest (eticheta veche devine invalidă)
      for (const line of productLines) {
        if (line.priceSnapshotCents !== product.priceCents) {
          await tx.artfestFairInventoryItem.update({
            where: { id: line.id },
            data: { priceSnapshotCents: product.priceCents, priceSyncedAt: now },
          });
          await writeEvent(tx, line, "PRICE_SYNCED", {
            before: { priceSnapshotCents: line.priceSnapshotCents },
            after: { priceSnapshotCents: product.priceCents },
            actorUserId: userId,
          });
        }
      }

      const isUnique = productLines.some((l) => l.isUnique);

      if (isUnique) {
        // B. unicat: indisponibil online cât timp e la târg; starea anterioară salvată
        const prevAvailability = product.availability;
        const prevReadyQty = product.readyQty;
        const res = await tx.product.updateMany({
          where: { id: productId, availability: prevAvailability, readyQty: prevReadyQty, stockScope: { not: "VARIANT" } },
          data: { availability: "SOLD_OUT", readyQty: prevReadyQty === null ? null : 0 },
        });
        if (res.count !== 1) {
          throw new FairError(409, "product_changed", `Produsul „${product.title}” a fost modificat între timp. Încearcă din nou.`);
        }
        for (const line of productLines) {
          await tx.artfestFairInventoryItem.update({
            where: { id: line.id },
            data: {
              onlineReservationMode: "FORCED_UNAVAILABLE",
              onlineReservedAt: now,
              onlineReservedQty: 0,
              onlinePrevAvailability: prevAvailability,
              onlinePrevReadyQty: prevReadyQty,
            },
          });
          await writeEvent(tx, line, "ONLINE_STOCK_RESERVED", {
            before: { availability: prevAvailability, readyQty: prevReadyQty },
            after: { availability: "SOLD_OUT", readyQty: prevReadyQty === null ? null : 0, mode: "FORCED_UNAVAILABLE" },
            actorUserId: userId,
          });
        }
      } else if (product.availability === "READY" && product.readyQty !== null && product.readyQty !== undefined) {
        // A. stoc urmărit: transfer atomic din stocul online (aceeași gardă ca checkout-ul)
        const total = productLines.reduce((sum, l) => sum + l.declaredQty, 0);
        const nextQty = product.readyQty - total;
        const res = await tx.product.updateMany({
          where: { id: productId, availability: "READY", readyQty: { gte: total }, stockScope: { not: "VARIANT" } },
          data: { readyQty: { decrement: total }, availability: nextQty <= 0 ? "SOLD_OUT" : "READY" },
        });
        if (res.count !== 1) {
          throw new FairError(
            409,
            "insufficient_online_stock",
            `Pentru „${product.title}” ai ${Math.max(0, product.readyQty)} bucăți în stocul online și ai declarat ${total} pentru târg. Mărește stocul produsului sau scade cantitatea.`,
            { productId, available: product.readyQty, requested: total }
          );
        }
        for (const line of productLines) {
          await tx.artfestFairInventoryItem.update({
            where: { id: line.id },
            data: { onlineReservationMode: "TRANSFERRED", onlineReservedAt: now, onlineReservedQty: line.declaredQty },
          });
          await writeEvent(tx, line, "ONLINE_STOCK_RESERVED", {
            before: { readyQty: product.readyQty, availability: "READY" },
            after: { readyQty: nextQty, availability: nextQty <= 0 ? "SOLD_OUT" : "READY", mode: "TRANSFERRED", reservedQty: line.declaredQty },
            actorUserId: userId,
          });
        }
      }
      // C. la comandă / precomandă / stoc neurmărit / epuizat, neunicat: fără rezervare online

      for (const line of productLines) {
        await writeEvent(tx, line, "SUBMITTED", {
          before: { status: "DRAFT" },
          after: { status: "SUBMITTED" },
          note: submittedNote,
          actorUserId: userId,
        });
      }
    }

    // produse manuale: prețul e al liniei, stocul online nu există (onlineReservationMode rămâne NONE)
    for (const line of manualLines) {
      await writeEvent(tx, line, "SUBMITTED", {
        before: { status: "DRAFT" },
        after: { status: "SUBMITTED", manual: true },
        note: submittedNote,
        actorUserId: userId,
      });
    }

    return lineIds;
  }, FAIR_TX_OPTIONS);
}

/*
 * Admin: trimite liniile DRAFT ale UNEI înscrieri, în numele participantului.
 * Aceleași validări, aceeași rezervare a stocului online și același jurnal ca la
 * trimiterea vendorului (submitDraftLines). Termenul inventarului NU se schimbă și
 * editarea NU se redeschide pentru vendor; după încheierea târgului se refuză.
 * Nu emite avize: liniile devin eligibile la următoarea deschidere a formularului.
 */
export async function adminSubmitDraftInventory({ registrationId, adminUserId, expectedLines, expectedQty, db = prisma, now = new Date() }) {
  const lines = Number(expectedLines);
  const qty = Number(expectedQty);
  if (!Number.isInteger(lines) || lines < 1 || !Number.isInteger(qty) || qty < 1) {
    throw new FairError(400, "confirmation_required", "Confirmă numărul de produse și bucăți afișat.");
  }

  const fair = await ensureFair(db);
  const fullFair = await db.artfestFair.findUnique({ where: { id: fair.id }, select: { id: true, endsAt: true } });
  const registration = await db.artfestFairRegistration.findUnique({
    where: { id: String(registrationId || "") },
    select: { id: true, fairId: true, vendorId: true, status: true },
  });
  if (!registration || registration.fairId !== fair.id) {
    throw new FairError(404, "registration_not_found", "Înscrierea nu există.");
  }
  if (registration.status !== "APPROVED") {
    throw new FairError(403, "registration_not_approved", "Se pot trimite produse doar pentru înscrierile aprobate.");
  }
  if (fairEnded(fullFair, now)) {
    throw new FairError(409, "fair_ended", "Târgul s-a încheiat. Produsele nu mai pot fi trimise în inventar.");
  }

  const submittedIds = await submitDraftLines({
    db,
    registrationId: registration.id,
    vendorId: registration.vendorId,
    userId: adminUserId || null,
    now,
    onBehalfOf: true,
    expected: { lines, qty },
  });
  return { submitted: submittedIds.length, submittedQty: qty };
}

/* ===================== Etichete ===================== */

function assertLabelPriceFresh(ctx, items, productById) {
  if (ctx.deadlinePassed) return; // după termen prețul e blocat => snapshot-ul e prețul de târg
  const stale = items.filter((item) => {
    const product = productById.get(item.productId);
    return product && product.priceCents !== item.priceSnapshotCents;
  });
  if (stale.length) {
    throw new FairError(409, "price_out_of_sync", "Prețul s-a schimbat pe Artfest. Sincronizează prețul înainte de a genera eticheta.", {
      problems: stale.map((s) => ({ id: s.id, title: s.titleSnapshot })),
    });
  }
}

/*
 * Modelul FAIR_PRICE: eticheta poartă prețul final stabilit de Admin. Fără el
 * (sau sub prețul vendorului) PDF-ul nu se generează - adminul vede lista.
 */
async function assertFinalPricesReady(db, items) {
  // liniile Artfest (stoc propriu) nu au înscriere / preț final
  const registrationIds = [...new Set(items.map((i) => i.registrationId).filter(Boolean))];
  if (!registrationIds.length) return;
  const regs = await db.artfestFairRegistration.findMany({
    where: { id: { in: registrationIds } },
    select: { id: true, pricingModel: true },
  });
  const models = new Map(regs.map((r) => [r.id, r.pricingModel || PRICING_MODELS.COMMISSION]));
  const problems = [];
  for (const item of items) {
    const issues = finalPriceIssues(item, models.get(item.registrationId));
    if (issues.length) problems.push({ id: item.id, title: item.titleSnapshot, reason: issues[0] });
  }
  if (problems.length) {
    const reason = problems[0].reason;
    throw new FairError(409, reason, `${FINAL_PRICE_MESSAGES[reason]} Eticheta nu se poate genera.`, { problems });
  }
}

export async function getLabelItems({ vendorId, id = null, db = prisma, now = new Date() }) {
  const ctx = await loadContext(db, vendorId, now);
  if (!ctx.registration || !ctx.approved) {
    throw new FairError(403, "registration_not_approved", "Inventarul este disponibil doar pentru înscrierile aprobate.");
  }

  let items;
  if (id) {
    const item = await findOwnedItem(db, vendorId, id);
    if (item.registrationId !== ctx.registration.id || !LABEL_INVENTORY_STATUSES.includes(item.status)) {
      throw new FairError(404, "inventory_item_not_found", "Linia de inventar nu a fost găsită.");
    }
    items = [item];
  } else {
    items = await db.artfestFairInventoryItem.findMany({
      where: { registrationId: ctx.registration.id, vendorId, status: { in: [...LABEL_INVENTORY_STATUSES] } },
      orderBy: { createdAt: "asc" },
    });
    if (!items.length) throw new FairError(404, "no_inventory_items", "Nu ai produse în inventar.");
  }

  assertLabelPriceFresh(ctx, items, await itemsWithProducts(db, items));
  await assertFinalPricesReady(db, items);
  return items;
}

/*
 * Etichetele generate din Admin: aceleași linii / același generator / aceeași
 * regulă de preț ca la vendor, dar doar pentru liniile valide din inventarul
 * târgului activ (trimise sau recepționate, înscriere APPROVED).
 *   id        -> o linie;  ids -> liniile selectate (toate trebuie să fie valide);
 *   vendorId  -> toate liniile vendorului;  altfel -> tot târgul.
 */
const ADMIN_LABEL_STATUSES = ["SUBMITTED", "RECEIVED"];
export const MAX_ADMIN_LABEL_SELECTION = 500;

export async function getAdminLabelItems({ id = null, ids = null, vendorId = null, db = prisma, now = new Date() } = {}) {
  if (ids) return getSelectedAdminLabelItems({ ids, db, now });
  const base = await ensureFair(db);
  const fair = await db.artfestFair.findUnique({
    where: { id: base.id },
    select: { id: true, inventoryDeadlineAt: true, endsAt: true },
  });

  let items;
  if (id) {
    const item = await db.artfestFairInventoryItem.findUnique({ where: { id: String(id) } });
    if (!item || item.fairId !== fair.id || !ADMIN_LABEL_STATUSES.includes(item.status)) {
      throw new FairError(404, "inventory_item_not_found", "Linia nu este în inventarul valid al târgului activ.");
    }
    items = [item];
  } else {
    items = await db.artfestFairInventoryItem.findMany({
      where: { fairId: fair.id, status: { in: ADMIN_LABEL_STATUSES }, ...(vendorId ? { vendorId: String(vendorId) } : {}) },
      orderBy: [{ vendorId: "asc" }, { createdAt: "asc" }],
    });
  }

  // doar participări aprobate (o participare anulată nu mai primește etichete de vânzare);
  // liniile Artfest (stoc propriu, fără înscriere) primesc etichete
  const registrationIds = [...new Set(items.map((i) => i.registrationId).filter(Boolean))];
  const approved = new Set(
    (registrationIds.length
      ? await db.artfestFairRegistration.findMany({ where: { id: { in: registrationIds }, status: "APPROVED" }, select: { id: true } })
      : []
    ).map((r) => r.id)
  );
  items = items.filter((i) => !i.registrationId || approved.has(i.registrationId));
  if (!items.length) {
    throw new FairError(id ? 409 : 404, id ? "registration_not_approved" : "no_inventory_items", id
      ? "Participarea vendorului nu este aprobată. Eticheta nu se poate genera."
      : "Nu există linii valide pentru etichete.");
  }

  // aceeași regulă ca la vendor: înainte de termen, prețul trebuie sincronizat
  const locked = deadlinePassed(fair, now) || fairEnded(fair, now);
  assertLabelPriceFresh({ deadlinePassed: locked }, items, await itemsWithProducts(db, items));
  await assertFinalPricesReady(db, items);
  return items;
}

// selecția din Admin: o linie invalidă (alt târg, ciornă, anulată, participare neaprobată)
// oprește tot PDF-ul, ca adminul să nu imprime fără să știe un set incomplet
async function getSelectedAdminLabelItems({ ids, db, now }) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((v) => String(v || "").trim()).filter(Boolean))];
  if (!wanted.length) throw new FairError(400, "no_items_selected", "Alege cel puțin un produs.");
  if (wanted.length > MAX_ADMIN_LABEL_SELECTION) {
    throw new FairError(400, "too_many_items", `Poți genera etichete pentru cel mult ${MAX_ADMIN_LABEL_SELECTION} produse odată.`);
  }

  const base = await ensureFair(db);
  const fair = await db.artfestFair.findUnique({
    where: { id: base.id },
    select: { id: true, inventoryDeadlineAt: true, endsAt: true },
  });
  const found = await db.artfestFairInventoryItem.findMany({
    where: { id: { in: wanted }, fairId: fair.id, status: { in: ADMIN_LABEL_STATUSES } },
  });
  const registrationIds = [...new Set(found.map((i) => i.registrationId).filter(Boolean))];
  const approved = new Set(
    (registrationIds.length
      ? await db.artfestFairRegistration.findMany({ where: { id: { in: registrationIds }, status: "APPROVED" }, select: { id: true } })
      : []
    ).map((r) => r.id)
  );
  const byId = new Map(found.filter((i) => !i.registrationId || approved.has(i.registrationId)).map((i) => [i.id, i]));
  const invalid = wanted.filter((v) => !byId.has(v));
  if (invalid.length) {
    throw new FairError(409, "label_items_invalid", "Unele produse selectate nu mai sunt în inventarul valid al târgului. Reîncarcă lista.", {
      problems: invalid.map((v) => ({ id: v })),
    });
  }

  // ordinea din PDF: pe vendor, apoi în ordinea adăugării (ca la etichetele târgului)
  const items = wanted
    .map((v) => byId.get(v))
    .sort((a, b) => String(a.vendorId).localeCompare(String(b.vendorId)) || new Date(a.createdAt) - new Date(b.createdAt));
  const locked = deadlinePassed(fair, now) || fairEnded(fair, now);
  assertLabelPriceFresh({ deadlinePassed: locked }, items, await itemsWithProducts(db, items));
  await assertFinalPricesReady(db, items);
  return items;
}

export async function markLabelsGenerated({ items, userId, db = prisma, now = new Date() }) {
  for (const item of items) {
    await db.artfestFairInventoryItem.update({
      where: { id: item.id },
      data: { labelPriceCents: fairSalePriceCents(item), labelGeneratedAt: now },
    });
    await writeEvent(db, item, "LABEL_GENERATED", {
      after: { labelPriceCents: fairSalePriceCents(item), copies: item.labelCopies ?? item.declaredQty },
      actorUserId: userId,
    });
  }
}

/* ===================== Prețul final (Admin, orice înscriere trimisă / aprobată) ===================== */

const FINAL_PRICE_STATUSES = ["DRAFT", "SUBMITTED", "RECEIVED"];

/*
 * Admin stabilește prețul final de vânzare la târg pentru o linie (indiferent de pricingModel).
 *  - nu atinge prețul produsului online și nici prețul vendorului (priceSnapshotCents);
 *  - minim prețul vendorului (vânzarea sub suma lui e blocată oricum în POS);
 *  - afectează doar vânzările VIITOARE: liniile vândute își păstrează valorile;
 *  - dacă eticheta e deja tipărită cu alt preț, NU trebuie retipărită: la casă se
 *    introduce prețul efectiv (labelReprintNeeded rămâne doar informativ).
 * Același lock pe linie ca vânzarea din POS: o vânzare în curs folosește fie
 * prețul vechi, fie pe cel nou, niciodată un amestec.
 */
export async function setFinalPrice({ id, body = {}, adminId, db = prisma, now = new Date() }) {
  const lineId = String(id || "").trim();
  const finalPriceCents = parseCents(body.finalPriceCents);
  if (finalPriceCents === null || finalPriceCents < 1) {
    throw new FairError(400, "invalid_final_price", "Introdu un preț final valid.", { fields: { finalPriceCents: "Preț mai mare de 0." } });
  }

  const result = await db.$transaction(async (tx) => {
    const base = await ensureFair(tx);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-line:${lineId}`}))`;
    const item = await tx.artfestFairInventoryItem.findUnique({ where: { id: lineId } });
    if (!item || item.fairId !== base.id || !FINAL_PRICE_STATUSES.includes(item.status)) {
      throw new FairError(404, "inventory_item_not_found", "Linia nu este în inventarul valid al târgului activ.");
    }
    // Artfest (stoc propriu): fără înscriere; prețul de vânzare se poate schimba ca la orice linie
    const ownedByArtfest = isArtfestOwned(item);
    const registration = ownedByArtfest
      ? null
      : await tx.artfestFairRegistration.findUnique({
          where: { id: item.registrationId },
          select: { id: true, status: true, pricingModel: true },
        });
    // prețul final se poate salva pentru înscrierile trimise / aprobate, indiferent de regulă;
    // NU schimbă pricingModel și nu înregistrează nicio acceptare
    if (!ownedByArtfest && (!registration || !["SUBMITTED", "APPROVED"].includes(registration.status))) {
      throw new FairError(409, "registration_not_active", "Participarea vendorului nu este trimisă sau aprobată.");
    }
    // regula unică: comision din prețul efectiv; un preț final sub cel sugerat e permis,
    // dar Admin vede că vendorul primește mai puțin decât prețul declarat (pricing.vendorNetCents)
    const fairRow = await tx.artfestFair.findUnique({ where: { id: base.id }, select: { commissionBps: true } });
    if (item.finalPriceCents === finalPriceCents) return { item, changed: false, commissionBps: fairRow?.commissionBps, model: registration?.pricingModel };

    const updated = await tx.artfestFairInventoryItem.update({
      where: { id: item.id },
      data: { finalPriceCents, finalPriceSetAt: now, finalPriceSetById: adminId || null },
    });
    await writeEvent(tx, item, "FINAL_PRICE_SET", {
      before: { finalPriceCents: item.finalPriceCents ?? null, vendorPriceCents: item.priceSnapshotCents },
      after: { finalPriceCents, vendorPriceCents: item.priceSnapshotCents },
      actorUserId: adminId || null,
    });
    return { item: updated, changed: true, commissionBps: fairRow?.commissionBps, model: registration?.pricingModel };
  }, FAIR_TX_OPTIONS);

  const { item } = result;
  const registrationModel = result.model || PRICING_MODELS.COMMISSION;
  const label = labelStateFor(item);
  return {
    changed: result.changed,
    item: {
      id: item.id,
      pricing: pricingView(item, registrationModel, Number.isInteger(result.commissionBps) ? lineCommissionBps(item, result.commissionBps) : result.commissionBps),
      label: { state: label, priceCents: item.labelPriceCents ?? null, generatedAt: item.labelGeneratedAt || null },
    },
    // eticheta tipărită are alt preț: se vinde cu prețul introdus la casă (retipărirea e opțională)
    labelReprintNeeded: label === "outdated",
  };
}

/* ===================== Produs manual adăugat de Admin (Etichete fără preț) ===================== */

/*
 * Admin adaugă un produs manual în inventarul unui participant: ACELAȘI flux ca vendorul
 * (addManualInventoryItem: înscriere aprobată, termenul pentru inventar, cod AF unic,
 * idempotență prin clientRequestId), apoi trimite DOAR linia nouă (submitDraftLines, în
 * numele participantului). Linia ajunge SUBMITTED și trebuie recepționată ca orice altă linie.
 */
export async function adminAddManualInventoryItem({ vendorId, adminId, body = {}, db = prisma, now = new Date(), randomInt, env }) {
  const added = await addManualInventoryItem({ vendorId, userId: adminId, body, db, now, randomInt, env });
  const lineId = added.item.id;
  const current = await db.artfestFairInventoryItem.findUnique({ where: { id: lineId } });
  if (current?.status === "DRAFT") {
    await submitDraftLines({ db, registrationId: current.registrationId, vendorId, userId: adminId, now, onBehalfOf: true, onlyLineIds: [lineId] });
  }
  const item = await db.artfestFairInventoryItem.findUnique({ where: { id: lineId } });
  return { item, duplicate: added.duplicate };
}

/*
 * Etichete FĂRĂ preț tipărit (cu codul AF al liniei): labelGeneratedAt setat, labelPriceCents NULL
 * => starea „blank”. POS-ul cere prețul efectiv la casă (orice înscriere aprobată).
 */
export async function markBlankLabelsGenerated({ item, copies, userId, db = prisma, now = new Date() }) {
  await db.artfestFairInventoryItem.update({ where: { id: item.id }, data: { labelPriceCents: null, labelGeneratedAt: now } });
  await writeEvent(db, item, "LABEL_GENERATED", { after: { labelPriceCents: null, blankPrice: true, copies }, actorUserId: userId });
}

/* ===================== Restricții pentru alte fluxuri ===================== */

// retragerea înscrierii: blocată după ce există inventar trimis / recepționat
export async function hasActiveInventory({ registrationId, db = prisma }) {
  const count = await db.artfestFairInventoryItem.count({
    where: { registrationId, status: { in: [...ACTIVE_INVENTORY_STATUSES] } },
  });
  return count > 0;
}
