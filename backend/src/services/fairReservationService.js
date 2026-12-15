// backend/src/services/fairReservationService.js
//
// Rezervări online din catalogul târgului (artfest.ro/cadou). Rezervarea NU e o vânzare: nu scade
// stocul fizic și nu generează deconturi; scade doar disponibilul pentru vânzare (catalog + POS):
//  - solicitarea (PENDING) ține stocul cel mult 12 h; confirmarea (CONFIRMED / READY_FOR_PICKUP) îl
//    ține până la termenul de ridicare (implicit 24 h, prelungibil din Admin). Expirarea se calculează
//    la citire (lib/fairReservationHolds.js); anularea / respingerea eliberează imediat;
//  - trimiterea, confirmarea, modificarea, anularea, eliberarea și finalizarea rulează sub lock-ul POS
//    al târgului (aceeași cheie ca vânzările), deci sunt serializate cu vânzările de la casă;
//  - POS-ul nu vinde direct bucățile rezervate pentru alt client; ele se eliberează explicit (cu motiv,
//    în istoricul rezervării), iar rezervarea afectată e modificată / anulată, nu lăsată aparent validă;
//  - finalizarea se face prin createSale (POS), cu cheie de idempotență stabilă, generată pe server
//    (fair-res:<id>:r<revizie>); verificarea stării și legarea vânzării de rezervare rulează în ACEEAȘI
//    tranzacție cu vânzarea: stocul se scade o singură dată, iar o reîncercare nu creează a doua vânzare;
//  - statusul plății e separat de statusul rezervării; „card la ridicare” NU înseamnă achitat.

import { prisma } from "../db.js";
import { FAIR_TX_OPTIONS } from "../config/artfestFair.js";
import {
  PUBLIC_PAYMENT_METHODS,
  RESERVATION_DUE_SOON_MS,
  RESERVATION_HOLD_STATUSES,
  RESERVATION_LIMITS,
  RESERVATION_OPEN_STATUSES,
  RESERVATION_PICKUP_HOURS,
} from "../config/artfestFairCatalog.js";
import {
  findCatalogFair,
  heldInPreparingReturns,
  invalidateCatalogCache,
  loadCatalogData,
  parseCartInput,
  publicQuote,
  quoteCart,
  reservationsCloseAt,
  reservationsOpen,
  totalsOf,
} from "./fairCatalogService.js";
import { createSale, percentOfCents, previewSale } from "./artfestFairPosService.js";
import {
  bucharestDate,
  cleanText,
  dateOnly,
  dateOnlyString,
  formatPhoneDisplay,
  isIsoDate,
  normalizePhone,
  sha256,
  validCustomerName,
} from "../lib/fairCatalogFormat.js";
import { emailAdminAboutReservation, notifyAdminsAboutReservation } from "./fairReservationNotifications.js";
import { holdUntil, holdingReservationWhere } from "../lib/fairReservationHolds.js";

export class CatalogError extends Error {
  constructor(status, code, message, payload = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{16,100}$/;
const SALE_KEY_PREFIX = (id) => `fair-res:${id}:`;
const saleKeyFor = (r) => `${SALE_KEY_PREFIX(r.id)}r${r.revision}`;

async function lockFairPos(tx, fairId) {
  // ACEEAȘI cheie ca POS-ul (artfestFairPosService.lockFairPos): confirmările se serializează cu vânzările
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-pos:${fairId}`}))`;
}

async function lockReservations(tx, fairId) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`artfest-fair-reservations:${fairId}`}))`;
}

function phoneHashOf(phone) {
  return sha256(`fair-res-phone:${phone}`);
}

function canonCart(cart) {
  const sort = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1)).map((l) => [l.id, l.quantity]);
  return { items: sort(cart.items), packaging: sort(cart.packaging) };
}

/* ===================== trimiterea publică ===================== */

function validateCustomer(body, { settings, fair, now }) {
  const fields = {};
  const name = validCustomerName(body.name, { min: RESERVATION_LIMITS.nameMin, max: RESERVATION_LIMITS.nameMax });
  if (!name) fields.name = "Scrie numele și prenumele (minimum 3 litere).";
  const phone = normalizePhone(body.phone);
  if (!phone) fields.phone = "Introdu un număr de telefon valid (ex. 0712 345 678).";
  const pickupDate = String(body.pickupDate || "").trim();
  const today = bucharestDate(now);
  const closeAt = reservationsCloseAt(settings, fair);
  const lastDate = closeAt ? bucharestDate(new Date(closeAt)) : null;
  if (!isIsoDate(pickupDate)) fields.pickupDate = "Alege data preferată de ridicare.";
  else if (pickupDate < today) fields.pickupDate = "Data de ridicare nu poate fi în trecut.";
  else if (lastDate && pickupDate > lastDate) fields.pickupDate = "Data de ridicare nu poate fi după încheierea târgului.";
  const slots = Array.isArray(settings?.pickupSlots) ? settings.pickupSlots : [];
  const pickupSlot = cleanText(body.pickupSlot, RESERVATION_LIMITS.slotMax) || null;
  if (pickupSlot && slots.length && !slots.includes(pickupSlot)) fields.pickupSlot = "Alege un interval din listă.";
  const paymentMethod = String(body.paymentMethod || "").trim();
  if (!PUBLIC_PAYMENT_METHODS.includes(paymentMethod)) fields.paymentMethod = "Alege cum plătești la ridicare: numerar sau card.";
  const customerNotes = cleanText(body.notes, RESERVATION_LIMITS.notesMax + 1, { multiline: true });
  if (customerNotes.length > RESERVATION_LIMITS.notesMax) fields.notes = `Maximum ${RESERVATION_LIMITS.notesMax} de caractere.`;
  const wrapNotes = cleanText(body.wrapNotes, RESERVATION_LIMITS.notesMax + 1, { multiline: true });
  if (wrapNotes.length > RESERVATION_LIMITS.notesMax) fields.wrapNotes = `Maximum ${RESERVATION_LIMITS.notesMax} de caractere.`;
  if (Object.keys(fields).length) throw new CatalogError(400, "invalid_fields", "Verifică datele completate.", { fields });
  return { name, phone, pickupDate, pickupSlot, paymentMethod, customerNotes: customerNotes || null, wrapNotes: wrapNotes || null };
}

function requestHashFor(customer, cart) {
  return sha256(JSON.stringify({ ...customer, cart: canonCart(cart) }));
}

/** Rezumatul trimis clientului (doar propria solicitare, din răspunsul POST). */
function publicSummary(reservation, lines) {
  return {
    reference: reservation.reference,
    status: reservation.status,
    paymentMethod: reservation.paymentMethod,
    pickupDate: dateOnlyString(reservation.pickupDate),
    pickupSlot: reservation.pickupSlot || null,
    lines: lines.map((l) => ({
      kind: l.kind,
      title: l.titleSnapshot,
      quantity: l.quantity,
      unitListCents: l.unitListCents,
      lineDiscountCents: l.lineDiscountCents,
      lineTotalCents: l.lineTotalCents,
    })),
    totals: {
      productsListCents: reservation.productsListCents,
      productsDiscountCents: reservation.productsDiscountCents,
      productsCents: reservation.productsListCents - reservation.productsDiscountCents,
      bagsCents: reservation.bagsCents,
      wrapCents: reservation.wrapCents,
      savingsCents: reservation.productsDiscountCents,
      totalCents: reservation.totalCents,
    },
  };
}

function lineRowsFromQuote(quote) {
  return quote.lines.map((l) => ({
    kind: l.kind,
    inventoryItemId: l.inventoryItemId,
    packagingId: l.packagingId || null,
    titleSnapshot: String(l.title || "").slice(0, 200),
    creatorSnapshot: l.creator ? String(l.creator).slice(0, 160) : null,
    imageUrlSnapshot: l.image || null,
    quantity: l.quantity,
    unitListCents: l.unitListCents,
    lineListCents: l.lineListCents,
    lineDiscountCents: l.lineDiscountCents,
    lineTotalCents: l.lineTotalCents,
    promoId: l.promoId,
    promoBps: l.promoBps,
    promoFunding: l.promoFunding,
  }));
}

function totalsColumns(totals) {
  return {
    productsListCents: totals.productsListCents,
    productsDiscountCents: totals.productsDiscountCents,
    bagsCents: totals.bagsCents,
    wrapCents: totals.wrapCents,
    totalCents: totals.totalCents,
  };
}

async function nextNumber(tx, fairId) {
  const last = await tx.artfestFairReservation.findFirst({ where: { fairId }, orderBy: { number: "desc" }, select: { number: true } });
  return (last?.number || 0) + 1;
}

export const referenceFor = (number) => `CAD-${String(number).padStart(4, "0")}`;

/**
 * Trimiterea unei solicitări (public, fără cont). Verifică pe server: setări, termene, anti-abuz,
 * prețuri și disponibilitate (direct în DB). Aceeași cheie / același conținut => aceeași rezervare.
 */
export async function submitReservation({ body = {}, idempotencyKey, db = prisma, now = new Date(), env = process.env, sendEmail = null, notify = notifyAdminsAboutReservation }) {
  const key = String(idempotencyKey || "").trim();
  if (!IDEMPOTENCY_RE.test(key)) throw new CatalogError(400, "idempotency_key_required", "Reîncarcă pagina și încearcă din nou.");

  const fair = await findCatalogFair(db);
  const settings = fair ? await db.artfestFairCatalogSettings.findUnique({ where: { fairId: fair.id } }) : null;
  if (!fair || !reservationsOpen(settings, fair, now)) {
    throw new CatalogError(409, "reservations_closed", "Rezervările online nu sunt disponibile în acest moment.");
  }

  // anti-spam: câmp ascuns + timp minim de completare
  if (cleanText(body.website, 200)) throw new CatalogError(400, "rejected", "Solicitarea nu a putut fi trimisă.");
  const started = Number(body.formStartedAt);
  if (!Number.isFinite(started) || now.getTime() - started < RESERVATION_LIMITS.minFillMs) {
    throw new CatalogError(400, "too_fast", "Verifică datele și trimite din nou solicitarea.");
  }

  const customer = validateCustomer(body, { settings, fair, now });
  let cart;
  try {
    cart = parseCartInput(body);
  } catch (e) {
    throw new CatalogError(400, e.code || "invalid_cart", "Coșul conține date invalide. Reîncarcă pagina.");
  }
  if (!cart.items.length) throw new CatalogError(400, "cart_empty", "Adaugă cel puțin un produs în coș.");
  const requestHash = requestHashFor(customer, cart);

  // retry / dublu click: aceeași cheie => aceeași solicitare
  const existingByKey = await db.artfestFairReservation.findUnique({ where: { idempotencyKey: key }, include: { lines: true } });
  if (existingByKey) {
    if (existingByKey.requestHash !== requestHash) throw new CatalogError(409, "idempotency_conflict", "Reîncarcă pagina și încearcă din nou.");
    return { replayed: true, reservation: publicSummary(existingByKey, existingByKey.lines) };
  }

  const phoneHash = phoneHashOf(customer.phone);
  const contentHash = sha256(JSON.stringify({ phoneHash, pickupDate: customer.pickupDate, cart: canonCart(cart) }));

  // aceeași solicitare trimisă din nou (alt tab / altă cheie) => aceeași rezervare; plafoanele per telefon / globale.
  // ÎNAINTEA cotației: prima solicitare ține deja stocul, deci repetarea ei nu trebuie să pară „indisponibil”.
  // Verificare rapidă aici, apoi din nou SUB LOCK (autoritar), ca cererile simultane să nu poată depăși plafoanele.
  const admission = (client) => admitReservation(client, { fairId: fair.id, contentHash, phoneHash, now });
  const dup = await admission(db);
  if (dup) return { replayed: true, duplicate: true, reservation: publicSummary(dup, dup.lines) };

  // prețuri + disponibilitate verificate acum, în DB; clientul trebuie să fi văzut exact această cotație
  // (verificare rapidă; cea autoritară se repetă sub lock, la creare)
  const quote = await quoteCart({ db, now, cart });
  if (!quote.ok) throw new CatalogError(409, "cart_changed", "Disponibilitatea unor produse s-a modificat. Verifică coșul actualizat.", { quote: publicQuote(quote) });
  if (String(body.quoteHash || "") !== quote.quoteHash) {
    throw new CatalogError(409, "quote_changed", "Prețurile sau cantitățile s-au actualizat. Verifică și confirmă coșul actualizat.", { quote: publicQuote(quote) });
  }

  let created;
  try {
    created = await db.$transaction(async (tx) => {
      // lock POS + rezervări (aceeași ordine ca la confirmare): două solicitări simultane pentru ultimul
      // exemplar și o vânzare la casă simultană sunt serializate; disponibilitatea se reverifică sub lock
      await lockFairPos(tx, fair.id);
      await lockReservations(tx, fair.id);
      const again = await tx.artfestFairReservation.findUnique({ where: { idempotencyKey: key }, include: { lines: true } });
      if (again) return { replay: again };
      const dupLocked = await admission(tx);
      if (dupLocked) return { replay: dupLocked };
      const locked = await quoteCart({ db: tx, now, cart });
      if (!locked.ok) throw new CatalogError(409, "cart_changed", "Disponibilitatea unor produse s-a modificat. Verifică coșul actualizat.", { quote: publicQuote(locked) });
      if (locked.quoteHash !== quote.quoteHash) {
        throw new CatalogError(409, "quote_changed", "Prețurile sau cantitățile s-au actualizat. Verifică și confirmă coșul actualizat.", { quote: publicQuote(locked) });
      }
      const number = await nextNumber(tx, fair.id);
      const reservation = await tx.artfestFairReservation.create({
        data: {
          fairId: fair.id,
          number,
          reference: referenceFor(number),
          status: "PENDING",
          paymentMethod: customer.paymentMethod,
          paymentStatus: "UNPAID",
          customerName: customer.name,
          customerPhone: customer.phone,
          phoneHash,
          pickupDate: dateOnly(customer.pickupDate),
          pickupSlot: customer.pickupSlot,
          customerNotes: customer.customerNotes,
          wrapNotes: customer.wrapNotes,
          ...totalsColumns(quote.totals),
          idempotencyKey: key,
          requestHash,
          contentHash,
          lines: { create: lineRowsFromQuote(quote) },
          events: { create: { type: "SUBMITTED", toStatus: "PENDING", data: { totalCents: quote.totals.totalCents, lines: quote.lines.length } } },
        },
        include: { lines: true },
      });
      return { reservation };
    }, FAIR_TX_OPTIONS);
  } catch (error) {
    if (error?.code === "P2002") {
      const again = await db.artfestFairReservation.findUnique({ where: { idempotencyKey: key }, include: { lines: true } });
      if (again) return { replayed: true, reservation: publicSummary(again, again.lines) };
    }
    throw error;
  }
  if (created.replay) return { replayed: true, reservation: publicSummary(created.replay, created.replay.lines) };

  const r = created.reservation;
  const notice = { ...r, pickupDate: dateOnlyString(r.pickupDate), itemCount: quote.totals.itemCount };
  // după commit; erorile nu afectează rezervarea salvată
  await notify({ db, kind: "new", reservation: notice });
  await emailAdminAboutReservation({ reservation: notice, env, send: sendEmail });
  return { replayed: false, reservation: publicSummary(r, r.lines) };
}

/**
 * Duplicat recent (aceeași solicitare) => îl întoarce; plafon depășit => CatalogError 429; altfel null.
 * Apelată o dată fără lock (rapid) și o dată sub lock-ul rezervărilor (autoritar).
 */
async function admitReservation(db, { fairId, contentHash, phoneHash, now }) {
  const dup = await db.artfestFairReservation.findFirst({
    where: { fairId, contentHash, status: "PENDING", createdAt: { gte: new Date(now.getTime() - RESERVATION_LIMITS.duplicateWindowMs) } },
    include: { lines: true },
  });
  if (dup) return dup;
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const [openForPhone, dayForPhone, lastHour] = await Promise.all([
    db.artfestFairReservation.count({ where: { fairId, phoneHash, status: "PENDING" } }),
    db.artfestFairReservation.count({ where: { fairId, phoneHash, createdAt: { gte: dayAgo } } }),
    db.artfestFairReservation.count({ where: { fairId, createdAt: { gte: hourAgo } } }),
  ]);
  if (openForPhone >= RESERVATION_LIMITS.maxOpenPerPhone || dayForPhone >= RESERVATION_LIMITS.maxPerPhonePerDay) {
    throw new CatalogError(429, "too_many_requests", "Ai deja solicitări în așteptare. Te contactăm în curând; pentru modificări sună-ne.");
  }
  if (lastHour >= RESERVATION_LIMITS.maxPerHourGlobal) {
    throw new CatalogError(429, "busy", "Primim multe solicitări în acest moment. Încearcă din nou în câteva minute.");
  }
  return null;
}

/* ===================== Admin: citire ===================== */

function adminLineView(l, current = null) {
  return {
    id: l.id,
    kind: l.kind,
    inventoryItemId: l.inventoryItemId,
    packagingId: l.packagingId,
    title: l.titleSnapshot,
    creator: l.creatorSnapshot,
    image: l.imageUrlSnapshot,
    quantity: l.quantity,
    completedQty: l.completedQty,
    unitListCents: l.unitListCents,
    lineListCents: l.lineListCents,
    lineDiscountCents: l.lineDiscountCents,
    lineTotalCents: l.lineTotalCents,
    promoBps: l.promoBps,
    promoFunding: l.promoFunding,
    current,
  };
}

function adminView(r, { lines = r.lines || [], currentByItem = null, sale = null, now = new Date() } = {}) {
  const until = holdUntil(r, now);
  return {
    // ține stocul acum? (PENDING: max. 12 h de la trimitere; confirmată: până la termenul de ridicare)
    holdsStock: Boolean(until),
    holdUntil: until,
    holdLapsed: !until && (r.status === "PENDING" || r.status === "CONFIRMED" || r.status === "READY_FOR_PICKUP"),
    id: r.id,
    reference: r.reference,
    status: r.status,
    paymentMethod: r.paymentMethod,
    paymentStatus: r.paymentStatus,
    customerName: r.customerName,
    customerPhone: r.customerPhone,
    customerPhoneDisplay: r.customerPhone ? formatPhoneDisplay(r.customerPhone) : null,
    pickupDate: dateOnlyString(r.pickupDate),
    pickupSlot: r.pickupSlot,
    pickupDeadlineAt: r.pickupDeadlineAt,
    customerNotes: r.customerNotes,
    wrapNotes: r.wrapNotes,
    adminNotes: r.adminNotes,
    totals: {
      productsListCents: r.productsListCents,
      productsDiscountCents: r.productsDiscountCents,
      productsCents: r.productsListCents - r.productsDiscountCents,
      bagsCents: r.bagsCents,
      wrapCents: r.wrapCents,
      savingsCents: r.productsDiscountCents,
      totalCents: r.totalCents,
    },
    revision: r.revision,
    changeNoticePending: r.changeNoticePending,
    setAsideConfirmed: r.setAsideConfirmed,
    saleId: r.saleId,
    sale,
    completedPartially: r.completedPartially,
    closedReason: r.closedReason,
    isNew: !r.viewedAt,
    createdAt: r.createdAt,
    confirmedAt: r.confirmedAt,
    readyAt: r.readyAt,
    completedAt: r.completedAt,
    canceledAt: r.canceledAt,
    rejectedAt: r.rejectedAt,
    expiredAt: r.expiredAt,
    anonymizedAt: r.anonymizedAt,
    lines: lines.map((l) => adminLineView(l, currentByItem ? currentByItem.get(l.inventoryItemId) || null : null)),
  };
}

const STATUS_FILTERS = {
  new: { status: "PENDING", viewedAt: null },
  pending: { status: "PENDING" },
  confirmed: { status: "CONFIRMED" },
  ready: { status: "READY_FOR_PICKUP" },
  completed: { status: "COMPLETED" },
  canceled: { status: "CANCELED" },
  rejected: { status: "REJECTED" },
  expired: { status: "EXPIRED" },
};

/** Statistici (rezervările NU sunt vânzări; vânzările = doar cele legate și neanulate în POS). */
export async function reservationStats({ db = prisma, fairId }) {
  const rows = await db.artfestFairReservation.findMany({
    where: { fairId },
    select: { status: true, totalCents: true, bagsCents: true, wrapCents: true, saleId: true },
  });
  const by = (s) => rows.filter((r) => r.status === s);
  const saleIds = rows.map((r) => r.saleId).filter(Boolean);
  const sales = saleIds.length
    ? await db.artfestFairSale.findMany({ where: { id: { in: saleIds } }, select: { id: true, totalPaidCents: true, status: true, voidedAt: true } })
    : [];
  const valid = sales.filter((s) => !s.voidedAt && s.status !== "VOIDED");
  let packagingSoldCents = 0;
  if (valid.length) {
    const reservations = await db.artfestFairReservation.findMany({
      where: { saleId: { in: valid.map((s) => s.id) } },
      select: { lines: { where: { kind: "PACKAGING" }, select: { inventoryItemId: true } }, saleId: true },
    });
    const pairs = reservations.flatMap((r) => r.lines.filter((l) => l.inventoryItemId).map((l) => ({ saleId: r.saleId, inventoryItemId: l.inventoryItemId })));
    if (pairs.length) {
      const saleLines = await db.artfestFairSaleLine.findMany({
        where: { OR: pairs.map((p) => ({ saleId: p.saleId, inventoryItemId: p.inventoryItemId })) },
        select: { lineGrossCents: true, returnedQty: true, quantity: true },
      });
      packagingSoldCents = saleLines.reduce((s, l) => s + l.lineGrossCents, 0);
    }
  }
  const sum = (list, f) => list.reduce((s, r) => s + (r[f] || 0), 0);
  const open = rows.filter((r) => RESERVATION_OPEN_STATUSES.includes(r.status));
  return {
    requests: rows.length,
    pending: by("PENDING").length,
    confirmed: by("CONFIRMED").length + by("READY_FOR_PICKUP").length,
    completed: by("COMPLETED").length,
    canceledOrExpired: by("CANCELED").length + by("EXPIRED").length + by("REJECTED").length,
    openValueCents: sum(open, "totalCents"),
    requestedValueCents: sum(rows, "totalCents"),
    salesFromReservationsCents: valid.reduce((s, x) => s + x.totalPaidCents, 0),
    salesCount: valid.length,
    packagingSoldCents,
    conversionPercent: rows.length ? Math.round((valid.length / rows.length) * 1000) / 10 : 0,
  };
}

/**
 * Întreținere „leneșă” la deschiderea listei Admin (fără cron / polling):
 *  - CONFIRMED / READY cu termenul depășit -> EXPIRED (+ notificare);
 *  - PENDING cu data preferată trecută -> EXPIRED;
 *  - reminder „expiră curând” (o dată per termen);
 *  - conflicte: rezervări confirmate peste disponibilul real (o notificare per stare).
 */
export async function runReservationMaintenance({ db = prisma, now = new Date(), notify = notifyAdminsAboutReservation, fairId }) {
  const today = bucharestDate(now);
  const expiring = await db.artfestFairReservation.findMany({
    where: {
      fairId,
      OR: [
        { status: { in: [...RESERVATION_HOLD_STATUSES] }, pickupDeadlineAt: { lt: now } },
        { status: "PENDING", pickupDate: { lt: dateOnly(today) } },
      ],
    },
    select: { id: true, status: true, reference: true },
  });
  let expired = 0;
  for (const r of expiring) {
    const res = await db.artfestFairReservation.updateMany({
      where: { id: r.id, status: r.status },
      data: { status: "EXPIRED", expiredAt: now, closedReason: r.status === "PENDING" ? "Data de ridicare a trecut fără confirmare." : "Termenul de ridicare a expirat." },
    });
    if (res.count) {
      expired += 1;
      await db.artfestFairReservationEvent.create({ data: { reservationId: r.id, type: "EXPIRED", fromStatus: r.status, toStatus: "EXPIRED" } });
      if (r.status !== "PENDING") await notify({ db, kind: "expired", reservation: r });
    }
  }
  if (expired) invalidateCatalogCache();

  const dueSoon = await db.artfestFairReservation.findMany({
    where: { fairId, status: { in: [...RESERVATION_HOLD_STATUSES] }, pickupDeadlineAt: { gte: now, lte: new Date(now.getTime() + RESERVATION_DUE_SOON_MS) } },
    select: { id: true, reference: true, pickupDeadlineAt: true },
  });
  for (const r of dueSoon) await notify({ db, kind: "due_soon", reservation: r, key: `due:${new Date(r.pickupDeadlineAt).getTime()}` });

  const conflicts = await detectConflicts({ db, now, fairId });
  for (const c of conflicts) await notify({ db, kind: "conflict", reservation: c, key: `conflict:${c.signature}` });
  return { expired, dueSoon: dueSoon.length, conflicts };
}

/**
 * Rezervările care țin stocul ACUM, al căror total nu mai încape în stocul real (vânzări POS, retururi,
 * rezervări existente dinaintea protecției POS). Doar SEMNALATE: nicio rezervare nu se anulează automat.
 * Prioritate: întâi cele confirmate (în ordinea confirmării), apoi solicitările neconfirmate.
 */
export async function detectConflicts({ db = prisma, now = new Date(), fairId }) {
  const rows = await db.artfestFairReservation.findMany({
    where: holdingReservationWhere({ fairId, now }),
    select: { id: true, reference: true, status: true, createdAt: true, confirmedAt: true, lines: { select: { inventoryItemId: true, quantity: true } } },
    orderBy: [{ confirmedAt: "asc" }, { createdAt: "asc" }],
  });
  const open = [...rows].sort((a, b) => (a.status === "PENDING") - (b.status === "PENDING"));
  if (!open.length) return [];
  const itemIds = [...new Set(open.flatMap((r) => r.lines.map((l) => l.inventoryItemId)).filter(Boolean))];
  const [items, held] = await Promise.all([
    db.artfestFairInventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, availableQty: true, status: true, saleBlockedAt: true } }),
    // stocul pus deoparte într-un retur în pregătire pleacă la vânzător: nu mai acoperă rezervarea
    heldInPreparingReturns(db, fairId),
  ]);
  const left = new Map(items.map((i) => [i.id, i.status === "RECEIVED" && !i.saleBlockedAt ? Math.max(0, i.availableQty - (held.get(i.id) || 0)) : 0]));
  const out = [];
  // alocare în ordinea confirmării: primele rezervări confirmate au prioritate
  for (const r of open) {
    const short = [];
    for (const l of r.lines) {
      if (!l.inventoryItemId) continue;
      const have = left.get(l.inventoryItemId) ?? 0;
      if (have < l.quantity) short.push({ inventoryItemId: l.inventoryItemId, quantity: l.quantity, available: Math.max(0, have) });
      left.set(l.inventoryItemId, have - l.quantity);
    }
    if (short.length) out.push({ id: r.id, reference: r.reference, status: r.status, short, signature: sha256(JSON.stringify(short)).slice(0, 16) });
  }
  return out;
}

export async function listReservations({ db = prisma, now = new Date(), filter = "all", q = "", notify = notifyAdminsAboutReservation } = {}) {
  const fair = await findCatalogFair(db);
  if (!fair) return { reservations: [], counts: {}, stats: null };
  const maintenance = await runReservationMaintenance({ db, now, notify, fairId: fair.id });
  const where = { fairId: fair.id, ...(STATUS_FILTERS[filter] || {}) };
  const term = cleanText(q, 60);
  if (term) {
    const digits = term.replace(/\D/g, "");
    where.OR = [
      { reference: { contains: term.toUpperCase() } },
      { customerName: { contains: term, mode: "insensitive" } },
      ...(digits.length >= 4 ? [{ customerPhone: { contains: digits.slice(-9) } }] : []),
    ];
  }
  const conflicts = maintenance.conflicts;
  const [rows, grouped, newCount, stats] = await Promise.all([
    db.artfestFairReservation.findMany({ where, include: { lines: true }, orderBy: { createdAt: "desc" }, take: 200 }),
    db.artfestFairReservation.groupBy({ by: ["status"], where: { fairId: fair.id }, _count: { _all: true } }),
    db.artfestFairReservation.count({ where: { fairId: fair.id, status: "PENDING", viewedAt: null } }),
    reservationStats({ db, fairId: fair.id }),
  ]);
  const counts = Object.fromEntries(grouped.map((g) => [g.status, g._count._all]));
  counts.NEW = newCount;
  const conflictIds = new Set(conflicts.map((c) => c.id));
  return {
    reservations: rows.map((r) => ({ ...adminView(r, { now }), conflict: conflictIds.has(r.id) })),
    counts,
    stats,
    maintenance: { expired: maintenance.expired, dueSoon: maintenance.dueSoon, conflicts: conflicts.map((c) => ({ id: c.id, reference: c.reference, short: c.short })) },
    posProtectsReservations: true,
  };
}

async function loadReservation(db, id) {
  const r = await db.artfestFairReservation.findUnique({
    where: { id: String(id || "") },
    include: { lines: { orderBy: { createdAt: "asc" } }, events: { orderBy: { createdAt: "asc" } } },
  });
  if (!r) throw new CatalogError(404, "not_found", "Rezervarea nu există.");
  return r;
}

async function saleSummary(db, saleId) {
  if (!saleId) return null;
  const s = await db.artfestFairSale.findUnique({
    where: { id: saleId },
    select: { id: true, receiptReference: true, totalPaidCents: true, paymentMethod: true, soldAt: true, status: true, voidedAt: true },
  });
  return s || null;
}

/** Disponibilitatea curentă a liniilor (pentru Admin): stoc real, rezervat de alții, preț curent. */
async function currentAvailability(db, r, now) {
  const itemIds = r.lines.map((l) => l.inventoryItemId).filter(Boolean);
  if (!itemIds.length) return new Map();
  const data = await loadCatalogData({ db, now, scope: "admin", itemIds, excludeReservationId: r.id });
  const map = new Map();
  for (const e of data?.entries || []) {
    map.set(e.item.id, {
      sellable: e.sellable,
      reason: e.reasons[0] || null,
      availableQty: e.item.availableQty,
      reservedByOthers: e.reservedQty,
      heldForReturns: e.heldQty,
      freeForThis: Math.max(0, e.item.availableQty - e.heldQty - e.reservedQty),
      barcode: e.item.barcode,
      includes: Array.isArray(e.item.accessories) && Number(e.item.accessoriesUnitCents) > 0 ? e.item.accessories.map((a) => a?.name).filter(Boolean) : [],
    });
  }
  return map;
}

export async function getReservation({ id, db = prisma, now = new Date() }) {
  const r = await loadReservation(db, id);
  if (!r.viewedAt) await db.artfestFairReservation.updateMany({ where: { id: r.id, viewedAt: null }, data: { viewedAt: now } });
  const [currentByItem, sale, conflicts] = await Promise.all([
    currentAvailability(db, r, now),
    saleSummary(db, r.saleId),
    detectConflicts({ db, now, fairId: r.fairId }),
  ]);
  const conflict = conflicts.find((c) => c.id === r.id) || null;
  return {
    reservation: {
      ...adminView(r, { currentByItem, sale, now }),
      conflict: Boolean(conflict),
      conflictShort: conflict ? conflict.short : [],
      events: r.events.map((e) => ({ id: e.id, type: e.type, fromStatus: e.fromStatus, toStatus: e.toStatus, actorUserId: e.actorUserId, data: e.data, createdAt: e.createdAt })),
    },
    posProtectsReservations: true,
  };
}

/* ===================== Admin: tranziții ===================== */

const TRANSITIONS = {
  confirm: ["PENDING"],
  reject: ["PENDING"],
  ready: ["CONFIRMED"],
  cancel: ["PENDING", "CONFIRMED", "READY_FOR_PICKUP"],
  update: ["PENDING", "CONFIRMED", "READY_FOR_PICKUP"],
  deadline: ["CONFIRMED", "READY_FOR_PICKUP"],
  checkout: ["CONFIRMED", "READY_FOR_PICKUP"],
};

function assertTransition(r, action) {
  if (!TRANSITIONS[action].includes(r.status)) {
    throw new CatalogError(409, "invalid_status", "Acțiunea nu este posibilă pentru statusul curent al rezervării.", { currentStatus: r.status });
  }
}

async function catalogContext(db) {
  const fair = await findCatalogFair(db);
  if (!fair) throw new CatalogError(409, "fair_missing", "Târgul nu este configurat.");
  const settings = await db.artfestFairCatalogSettings.findUnique({ where: { fairId: fair.id } });
  return { fair, settings };
}

function defaultDeadline({ settings, fair, now }) {
  const hours = Number(settings?.pickupHours) || RESERVATION_PICKUP_HOURS.default;
  let deadline = new Date(now.getTime() + hours * 60 * 60 * 1000);
  const closeAt = reservationsCloseAt(settings, fair);
  if (closeAt && deadline > new Date(closeAt)) deadline = new Date(closeAt);
  return deadline;
}

function parseDeadline(value, { settings, fair, now }) {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) throw new CatalogError(400, "invalid_deadline", "Termen de ridicare invalid.", { fields: { pickupDeadlineAt: "Alege data și ora." } });
  if (d <= now) throw new CatalogError(400, "invalid_deadline", "Termenul trebuie să fie în viitor.", { fields: { pickupDeadlineAt: "Alege un moment în viitor." } });
  const closeAt = reservationsCloseAt(settings, fair);
  if (closeAt && d > new Date(closeAt)) {
    throw new CatalogError(400, "invalid_deadline", "Termenul nu poate depăși încheierea târgului.", { fields: { pickupDeadlineAt: "Cel târziu la încheierea târgului." } });
  }
  return d;
}

async function writeEvent(tx, reservationId, type, { fromStatus = null, toStatus = null, actorUserId = null, data = null } = {}) {
  await tx.artfestFairReservationEvent.create({ data: { reservationId, type, fromStatus, toStatus, actorUserId, data } });
}

/**
 * Verifică disponibilitatea liniilor (stoc real − retururi în pregătire − alte rezervări confirmate),
 * în tranzacția curentă. Întoarce problemele (gol = OK).
 */
async function availabilityProblems(tx, r, now) {
  const itemIds = r.lines.map((l) => l.inventoryItemId).filter(Boolean);
  const data = await loadCatalogData({ db: tx, now, scope: "admin", itemIds, excludeReservationId: r.id });
  const byId = new Map((data?.entries || []).map((e) => [e.item.id, e]));
  const problems = [];
  for (const l of r.lines) {
    const e = l.inventoryItemId ? byId.get(l.inventoryItemId) : null;
    if (!e || !e.sellable) {
      problems.push({ lineId: l.id, title: l.titleSnapshot, reason: e?.reasons?.[0] || "unavailable", requested: l.quantity, available: 0 });
      continue;
    }
    const free = Math.max(0, e.item.availableQty - e.heldQty - e.reservedQty);
    if (free < l.quantity) problems.push({ lineId: l.id, title: l.titleSnapshot, reason: "insufficient_stock", requested: l.quantity, available: free });
  }
  return problems;
}

/** Cotația curentă a compoziției rezervării, comparată cu cea salvată. */
async function requoteReservation(db, r, now, cart = null) {
  const c = cart || {
    items: r.lines.filter((l) => l.kind === "PRODUCT" && l.inventoryItemId).map((l) => ({ id: l.inventoryItemId, quantity: l.quantity })),
    packaging: r.lines.filter((l) => l.kind === "PACKAGING" && l.packagingId).map((l) => ({ id: l.packagingId, quantity: l.quantity })),
  };
  const quote = await quoteCart({ db, now, cart: c, excludeReservationId: r.id });
  return quote;
}

/**
 * S-a schimbat ce i s-a promis clientului? Liniile cu reducere de CAMPANIE salvată păstrează prețul promis
 * chiar dacă între timp campania s-a încheiat / a fost oprită / aprobarea a fost retrasă (POS-ul aplică
 * reducerea salvată, nu campania curentă): contează doar prețul de listă și cantitatea. Celelalte linii
 * (fără campanie): totalul liniei trebuie să fie identic (ex. reducerea automată POS s-a încheiat).
 */
function pricesChanged(r, quote) {
  const saved = new Map(r.lines.map((l) => [`${l.kind}:${l.kind === "PACKAGING" ? l.packagingId : l.inventoryItemId}`, l]));
  if (quote.lines.length !== r.lines.length) return true;
  let promised = false;
  for (const l of quote.lines) {
    const s = saved.get(`${l.kind}:${l.id}`);
    if (!s || s.quantity !== l.quantity) return true;
    if (s.promoBps) {
      promised = true;
      if (s.unitListCents !== l.unitListCents) return true;
      continue;
    }
    if (s.lineTotalCents !== l.lineTotalCents || s.lineDiscountCents !== l.lineDiscountCents) return true;
  }
  return promised ? false : quote.totals.totalCents !== r.totalCents;
}

/* ===================== modificare: prețurile promise se păstrează ===================== */

const lineKey = (kind, id) => `${kind}:${id}`;
const savedLineKey = (l) => lineKey(l.kind, l.kind === "PACKAGING" ? l.packagingId : l.inventoryItemId);

/**
 * Prețul SALVAT al unei linii (promis clientului), aplicat unei cantități. Campania salvată se aplică
 * cu aceeași formulă ca la rezervare / POS (ARTFEST: % din valoarea liniei; VENDOR: % pe bucată).
 * null = linia avea o reducere automată POS, care nu se poate scala exact la altă cantitate.
 */
export function keptLinePricing(s, quantity) {
  const unit = s.unitListCents;
  const lineList = unit * quantity;
  let discount;
  if (quantity === s.quantity) discount = s.lineDiscountCents || 0;
  else if (s.promoBps && s.promoFunding === "ARTFEST") discount = percentOfCents(lineList, s.promoBps);
  else if (s.promoBps && s.promoFunding === "VENDOR") discount = percentOfCents(unit, s.promoBps) * quantity;
  else if (!s.lineDiscountCents) discount = 0;
  else return null;
  return {
    unitListCents: unit,
    lineListCents: lineList,
    lineDiscountCents: discount,
    lineTotalCents: lineList - discount,
    promoId: s.promoId || null,
    promoBps: s.promoBps || null,
    promoFunding: s.promoFunding || null,
  };
}

/**
 * Compoziția nouă a rezervării, cu prețurile promise păstrate:
 *  - cantitățile deja rezervate (aceeași sau mai mică) păstrează prețul și reducerea salvate, chiar dacă
 *    între timp campania s-a încheiat / a fost oprită;
 *  - produsele noi (inclusiv pungi, scrisori, felicitări) primesc prețul și regulile curente;
 *  - o cantitate MĂRITĂ e permisă doar dacă prețul curent pe bucată e identic cu cel promis (o linie nu
 *    poate amesteca prețuri, iar POS-ul încasează o singură regulă pe linie) - altfel e semnalată (blocked).
 * Nu modifică nimic (funcție pură); sumele vânzătorilor nu se recalculează retroactiv (POS-ul folosește
 * la finalizare prețul salvat al fiecărei linii).
 */
export function mergeReservationLines(r, quote) {
  const saved = new Map(r.lines.map((l) => [savedLineKey(l), l]));
  const seen = new Set();
  const lines = [];
  const blocked = [];
  for (const q of quote.lines) {
    const key = lineKey(q.kind, q.id);
    seen.add(key);
    const s = saved.get(key);
    const current = {
      unitListCents: q.unitListCents,
      lineListCents: q.lineListCents,
      lineDiscountCents: q.lineDiscountCents,
      lineTotalCents: q.lineTotalCents,
      promoId: q.promoId || null,
      promoBps: q.promoBps || null,
      promoFunding: q.promoFunding || null,
    };
    let pricing = current;
    let status = "new";
    if (s) {
      const kept = keptLinePricing(s, q.quantity);
      if (q.quantity > s.quantity) {
        const same = kept && kept.lineTotalCents === current.lineTotalCents && (kept.promoBps || null) === current.promoBps;
        if (!same) {
          blocked.push({
            kind: q.kind,
            id: q.id,
            title: q.title,
            savedQuantity: s.quantity,
            requested: q.quantity,
            savedUnitCents: Math.round(s.lineTotalCents / s.quantity),
            savedPromoBps: s.promoBps || null,
            currentUnitCents: Math.round(current.lineTotalCents / q.quantity),
            currentPromoBps: current.promoBps,
          });
        }
        pricing = kept || current;
        status = "increased";
      } else if (kept) {
        pricing = kept;
        status = q.quantity === s.quantity ? "kept" : "reduced";
      } else {
        status = "repriced";
      }
    }
    // la casă: liniile Artfest (ambalaje / accesorii) se încasează la prețul salvat; produsele vânzătorilor
    // folosesc prețul curent din POS (+ campania salvată) - diferența e semnalată înainte de salvare
    const posPriceDiffers =
      q.kind === "PRODUCT" && (pricing.promoBps ? q.unitListCents !== pricing.unitListCents : pricing.lineTotalCents !== current.lineTotalCents);
    lines.push({
      ...q,
      ...pricing,
      quantity: q.quantity,
      status,
      savedQuantity: s?.quantity || 0,
      savedLineTotalCents: s?.lineTotalCents ?? null,
      currentLineTotalCents: current.lineTotalCents,
      currentPromoBps: current.promoBps,
      keptPromise: Boolean(s && pricing !== current && (pricing.lineTotalCents !== current.lineTotalCents || pricing.promoBps !== current.promoBps)),
      posPriceDiffers,
    });
  }
  const removed = r.lines.filter((l) => !seen.has(savedLineKey(l))).map((l) => ({ kind: l.kind, title: l.titleSnapshot, quantity: l.quantity, lineTotalCents: l.lineTotalCents }));
  const totals = totalsOf(lines);
  const changed =
    removed.length > 0 ||
    lines.some((l) => {
      const s = saved.get(lineKey(l.kind, l.id));
      return !s || s.quantity !== l.quantity || s.lineTotalCents !== l.lineTotalCents || (s.lineDiscountCents || 0) !== l.lineDiscountCents;
    });
  return { lines, removed, blocked, totals, changed };
}

function mergeView(r, quote, merged) {
  return {
    ok: quote.ok && !merged.blocked.length,
    problems: quote.problems,
    blocked: merged.blocked,
    changed: merged.changed,
    removed: merged.removed,
    lines: merged.lines.map((l) => ({
      kind: l.kind,
      id: l.id,
      packagingKind: l.packagingKind || null,
      title: l.title,
      quantity: l.quantity,
      savedQuantity: l.savedQuantity,
      status: l.status,
      unitListCents: l.unitListCents,
      lineDiscountCents: l.lineDiscountCents,
      lineTotalCents: l.lineTotalCents,
      promoBps: l.promoBps,
      savedLineTotalCents: l.savedLineTotalCents,
      currentLineTotalCents: l.currentLineTotalCents,
      currentPromoBps: l.currentPromoBps,
      keptPromise: l.keptPromise,
      posPriceDiffers: l.posPriceDiffers,
    })),
    before: totalsColumns(r),
    totals: totalsColumns(merged.totals),
  };
}

function parseUpdateCart(body) {
  if (body.items === undefined && body.packaging === undefined) return null;
  let cart;
  try {
    cart = parseCartInput({ items: body.items || [], packaging: body.packaging || [] });
  } catch (e) {
    throw new CatalogError(400, e.code || "invalid_cart", "Compoziție invalidă.");
  }
  if (!cart.items.length) throw new CatalogError(400, "cart_empty", "Rezervarea trebuie să conțină cel puțin un produs. Pentru renunțare totală, anulează rezervarea.");
  return cart;
}

/** Previzualizarea modificării (fără scrieri): ce se păstrează, ce e nou, ce diferă, totalul nou. */
export async function previewReservationUpdate({ id, body = {}, db = prisma, now = new Date() }) {
  const r = await loadReservation(db, id);
  assertTransition(r, "update");
  const cart = parseUpdateCart(body);
  if (!cart) throw new CatalogError(400, "invalid_cart", "Trimite compoziția dorită.");
  const quote = await requoteReservation(db, r, now, cart);
  return mergeView(r, quote, mergeReservationLines(r, quote));
}

export async function confirmReservation({ id, body = {}, adminId, db = prisma, now = new Date() }) {
  if (body.setAsideConfirmed !== true) {
    throw new CatalogError(400, "set_aside_required", "Confirmă că ai pus fizic deoparte produsele (POS-ul nu le mai vinde direct, dar ele trebuie să fie la căsuță).", {
      fields: { setAsideConfirmed: "Bifează după ce ai pus produsele deoparte." },
    });
  }
  const { fair, settings } = await catalogContext(db);
  const result = await db.$transaction(async (tx) => {
    // aceeași cheie ca POS-ul: nicio vânzare nu poate rula între verificare și confirmare
    await lockFairPos(tx, fair.id);
    await lockReservations(tx, fair.id);
    const r = await loadReservation(tx, id);
    assertTransition(r, "confirm");
    if (r.changeNoticePending) {
      throw new CatalogError(409, "change_notice_pending", "Rezervarea a fost modificată: comunică întâi clientului modificările și marchează-le ca transmise.");
    }
    const problems = await availabilityProblems(tx, r, now);
    if (problems.length) throw new CatalogError(409, "availability_conflict", "Unele produse nu mai sunt disponibile în cantitatea rezervată.", { problems });
    const quote = await requoteReservation(tx, r, now);
    if (!quote.ok || pricesChanged(r, quote)) {
      throw new CatalogError(409, "quote_changed", "Prețul sau conținutul s-a modificat față de solicitare. Actualizează rezervarea și anunță clientul.", {
        quote: publicQuote(quote),
      });
    }
    const deadline = body.pickupDeadlineAt ? parseDeadline(body.pickupDeadlineAt, { settings, fair, now }) : defaultDeadline({ settings, fair, now });
    const upd = await tx.artfestFairReservation.updateMany({
      where: { id: r.id, status: "PENDING" },
      data: { status: "CONFIRMED", confirmedAt: now, confirmedById: adminId || null, setAsideConfirmed: true, pickupDeadlineAt: deadline, viewedAt: r.viewedAt || now },
    });
    if (!upd.count) throw new CatalogError(409, "invalid_status", "Rezervarea a fost modificată între timp. Reîncarcă.");
    await writeEvent(tx, r.id, "CONFIRMED", { fromStatus: "PENDING", toStatus: "CONFIRMED", actorUserId: adminId, data: { pickupDeadlineAt: deadline } });
    return r.id;
  }, FAIR_TX_OPTIONS);
  invalidateCatalogCache();
  return getReservation({ id: result, db, now });
}

async function simpleTransition({ id, action, toStatus, adminId, db, now, data = {}, eventData = null, notifyKind = null, notify = notifyAdminsAboutReservation }) {
  const pre = await loadReservation(db, id);
  assertTransition(pre, action);
  // sub lock-ul POS: anularea / respingerea nu se pot intercala cu finalizarea prin POS (vânzarea și
  // legarea ei de rezervare sunt în aceeași tranzacție, sub același lock)
  const r = await db.$transaction(async (tx) => {
    await lockFairPos(tx, pre.fairId);
    const cur = await loadReservation(tx, id);
    assertTransition(cur, action);
    // o vânzare POS deja creată (legătura eșuată) nu se poate „anula” din rezervare
    if (action === "cancel" || action === "reject") await assertNoLinkedSale(tx, cur);
    const upd = await tx.artfestFairReservation.updateMany({ where: { id: cur.id, status: cur.status }, data: { status: toStatus, ...data } });
    if (!upd.count) throw new CatalogError(409, "invalid_status", "Rezervarea a fost modificată între timp. Reîncarcă.");
    await writeEvent(tx, cur.id, toStatus, { fromStatus: cur.status, toStatus, actorUserId: adminId, data: eventData });
    return cur;
  }, FAIR_TX_OPTIONS);
  invalidateCatalogCache();
  if (notifyKind) await notify({ db, kind: notifyKind, reservation: r });
  return getReservation({ id: r.id, db, now });
}

function reasonText(body, required = false) {
  const reason = cleanText(body?.reason, 300);
  if (required && reason.length < 3) throw new CatalogError(400, "reason_required", "Scrie motivul (va fi comunicat clientului).", { fields: { reason: "Motivul este obligatoriu." } });
  return reason || null;
}

export async function rejectReservation({ id, body = {}, adminId, db = prisma, now = new Date() }) {
  const reason = reasonText(body, true);
  return simpleTransition({ id, action: "reject", toStatus: "REJECTED", adminId, db, now, data: { rejectedAt: now, closedReason: reason }, eventData: { reason } });
}

export async function cancelReservation({ id, body = {}, adminId, db = prisma, now = new Date(), notify }) {
  const reason = reasonText(body, true);
  return simpleTransition({ id, action: "cancel", toStatus: "CANCELED", adminId, db, now, data: { canceledAt: now, closedReason: reason }, eventData: { reason }, notifyKind: "canceled", notify });
}

export async function markReady({ id, adminId, db = prisma, now = new Date() }) {
  const r = await loadReservation(db, id);
  if (r.changeNoticePending) throw new CatalogError(409, "change_notice_pending", "Comunică întâi clientului modificările rezervării.");
  return simpleTransition({ id, action: "ready", toStatus: "READY_FOR_PICKUP", adminId, db, now, data: { readyAt: now } });
}

/**
 * Termenul de ridicare (prelungire / scurtare din Admin). Dacă termenul trecuse (stocul nu mai era ținut)
 * sau rezervarea confirmată a expirat deja, prelungirea o REACTIVEAZĂ doar dacă produsele sunt încă
 * disponibile (verificat sub lock-ul POS: între timp ele s-ar fi putut vinde / rezerva de alții).
 */
export async function setDeadline({ id, body = {}, adminId, db = prisma, now = new Date() }) {
  const { fair, settings } = await catalogContext(db);
  const deadline = parseDeadline(body.pickupDeadlineAt, { settings, fair, now });
  const result = await db.$transaction(async (tx) => {
    await lockFairPos(tx, fair.id);
    await lockReservations(tx, fair.id);
    const r = await loadReservation(tx, id);
    const reactivate = r.status === "EXPIRED" && Boolean(r.confirmedAt) && !r.saleId;
    if (!reactivate) assertTransition(r, "deadline");
    if (reactivate) await assertNoLinkedSale(tx, r);
    const lapsed = reactivate || !holdUntil(r, now);
    if (lapsed) {
      const problems = await availabilityProblems(tx, r, now);
      if (problems.length) {
        throw new CatalogError(409, "availability_conflict", "Termenul trecuse și unele produse nu mai sunt disponibile în cantitatea rezervată.", { problems });
      }
    }
    const upd = await tx.artfestFairReservation.updateMany({
      where: { id: r.id, status: r.status },
      data: { pickupDeadlineAt: deadline, ...(reactivate ? { status: "CONFIRMED", expiredAt: null, closedReason: null } : {}) },
    });
    if (!upd.count) throw new CatalogError(409, "invalid_status", "Rezervarea a fost modificată între timp. Reîncarcă.");
    await writeEvent(tx, r.id, "DEADLINE_CHANGED", {
      actorUserId: adminId,
      ...(reactivate ? { fromStatus: "EXPIRED", toStatus: "CONFIRMED" } : {}),
      data: { from: r.pickupDeadlineAt, to: deadline, reactivated: reactivate, lapsed },
    });
    return r.id;
  }, FAIR_TX_OPTIONS);
  invalidateCatalogCache();
  return getReservation({ id: result, db, now });
}

export async function markCustomerNotified({ id, adminId, db = prisma, now = new Date() }) {
  const r = await loadReservation(db, id);
  if (!r.changeNoticePending) return getReservation({ id: r.id, db, now });
  await db.artfestFairReservation.update({ where: { id: r.id }, data: { changeNoticePending: false } });
  await writeEvent(db, r.id, "CUSTOMER_NOTIFIED", { actorUserId: adminId, data: { revision: r.revision } });
  return getReservation({ id: r.id, db, now });
}

/** Notele interne (fără efect asupra prețului / conținutului). */
export async function setAdminNotes({ id, body = {}, adminId, db = prisma, now = new Date() }) {
  const r = await loadReservation(db, id);
  const adminNotes = cleanText(body.adminNotes, 2000, { multiline: true }) || null;
  await db.artfestFairReservation.update({ where: { id: r.id }, data: { adminNotes } });
  await writeEvent(db, r.id, "ADMIN_NOTES", { actorUserId: adminId });
  return getReservation({ id: r.id, db, now });
}

/**
 * Modificarea rezervării (compoziție, data de ridicare, instrucțiuni de ambalare). Compoziția = lista
 * completă dorită (ca în coșul public); se recalculează prețurile curente. Orice schimbare de preț /
 * conținut => revision++ și „de comunicat clientului”. Pentru rezervările confirmate, disponibilitatea
 * se verifică sub lock-ul POS.
 */
export async function updateReservation({ id, body = {}, adminId, db = prisma, now = new Date() }) {
  const { fair, settings } = await catalogContext(db);
  const cart = parseUpdateCart(body);
  const result = await db.$transaction(async (tx) => {
    await lockFairPos(tx, fair.id);
    await lockReservations(tx, fair.id);
    const r = await loadReservation(tx, id);
    assertTransition(r, "update");
    await assertNoLinkedSale(tx, r);
    const data = {};
    const changes = {};
    if (body.pickupDate !== undefined) {
      const d = String(body.pickupDate || "");
      const closeAt = reservationsCloseAt(settings, fair);
      if (!isIsoDate(d) || d < bucharestDate(now) || (closeAt && d > bucharestDate(new Date(closeAt)))) {
        throw new CatalogError(400, "invalid_fields", "Dată de ridicare invalidă.", { fields: { pickupDate: "Alege o dată până la încheierea târgului." } });
      }
      if (d !== dateOnlyString(r.pickupDate)) {
        data.pickupDate = dateOnly(d);
        changes.pickupDate = d;
      }
    }
    if (body.pickupSlot !== undefined) data.pickupSlot = cleanText(body.pickupSlot, RESERVATION_LIMITS.slotMax) || null;
    if (body.wrapNotes !== undefined) {
      const w = cleanText(body.wrapNotes, RESERVATION_LIMITS.notesMax, { multiline: true }) || null;
      if (w !== r.wrapNotes) {
        data.wrapNotes = w;
        changes.wrapNotes = true;
      }
    }
    let contentChanged = false;
    if (cart) {
      const quote = await requoteReservation(tx, r, now, cart);
      if (!quote.ok) throw new CatalogError(409, "availability_conflict", "Unele produse nu sunt disponibile în cantitatea cerută.", { problems: quote.problems, quote: publicQuote(quote) });
      // prețurile promise (inclusiv reducerile campaniilor încheiate între timp) se păstrează pentru
      // cantitățile deja rezervate; produsele / cantitățile noi primesc prețul curent
      const merged = mergeReservationLines(r, quote);
      if (merged.blocked.length) {
        throw new CatalogError(409, "price_mix_conflict", "Cantitatea mărită ar amesteca prețul promis cu prețul curent. Verifică previzualizarea.", {
          preview: mergeView(r, quote, merged),
        });
      }
      if (merged.changed) {
        contentChanged = true;
        await tx.artfestFairReservationLine.deleteMany({ where: { reservationId: r.id } });
        await tx.artfestFairReservationLine.createMany({ data: lineRowsFromQuote({ lines: merged.lines }).map((l) => ({ ...l, reservationId: r.id })) });
        Object.assign(data, totalsColumns(merged.totals));
        changes.totalCents = { from: r.totalCents, to: merged.totals.totalCents };
        changes.keptPromises = merged.lines.filter((l) => l.keptPromise).map((l) => l.title);
      }
    }
    if (!Object.keys(data).length) return r.id;
    const noticeNeeded = contentChanged || Boolean(changes.pickupDate) || Boolean(changes.wrapNotes);
    await tx.artfestFairReservation.update({
      where: { id: r.id },
      data: { ...data, ...(contentChanged ? { revision: { increment: 1 } } : {}), ...(noticeNeeded ? { changeNoticePending: true } : {}) },
    });
    await writeEvent(tx, r.id, "UPDATED", { actorUserId: adminId, data: changes });
    return r.id;
  }, FAIR_TX_OPTIONS);
  invalidateCatalogCache();
  return getReservation({ id: result, db, now });
}

/* ===================== finalizarea prin POS ===================== */

/** O vânzare POS creată deja pentru această rezervare (orice revizie)? */
async function findLinkedSaleByKey(db, r) {
  return db.artfestFairSale.findFirst({
    where: { idempotencyKey: { startsWith: SALE_KEY_PREFIX(r.id) } },
    select: { id: true, idempotencyKey: true, paymentMethod: true, totalPaidCents: true, voidedAt: true, status: true },
    orderBy: { createdAt: "asc" },
  });
}

async function assertNoLinkedSale(db, r) {
  if (r.saleId) throw new CatalogError(409, "already_completed", "Rezervarea are deja o vânzare POS.");
  const sale = await findLinkedSaleByKey(db, r);
  if (sale) throw new CatalogError(409, "sale_exists_reconcile", "Există deja o vânzare POS pentru această rezervare. Folosește „Reconciliază”.", { saleId: sale.id });
}

/** Liniile alese la casă (finalizare parțială): implicit tot ce s-a rezervat. */
function chosenLines(r, rawLines) {
  if (rawLines === undefined || rawLines === null) return r.lines.map((l) => ({ line: l, quantity: l.quantity }));
  if (!Array.isArray(rawLines)) throw new CatalogError(400, "invalid_lines", "Selecție invalidă.");
  const byId = new Map(r.lines.map((l) => [l.id, l]));
  const out = [];
  for (const raw of rawLines) {
    const l = byId.get(String(raw?.lineId || ""));
    const qty = Number(raw?.quantity);
    if (!l || !Number.isInteger(qty) || qty < 0 || qty > l.quantity) throw new CatalogError(400, "invalid_lines", "Cantitate invalidă pentru finalizare.");
    if (qty > 0) out.push({ line: l, quantity: qty });
  }
  if (!out.some((x) => x.line.kind === "PRODUCT")) throw new CatalogError(400, "invalid_lines", "Selectează cel puțin un produs ridicat.");
  return out;
}

/**
 * Coșul POS pentru rezervare, construit DOAR din liniile salvate (prețul acceptat de client):
 * aceleași linii de inventar; campania salvată -> intrarea POS existentă (discountBps ARTFEST /
 * preț efectiv VENDOR); ambalajele = produse Artfest - stoc propriu. Același conținut => același
 * hash POS => o reîncercare întoarce aceeași vânzare.
 */
export function posLinesFor(chosen, currentUnitByLine = null) {
  return chosen.map(({ line: l, quantity }) => {
    const input = { inventoryItemId: l.inventoryItemId, quantity };
    // ambalaje / accesorii (produse Artfest, 100% Artfest): clientul plătește prețul confirmat în rezervare,
    // chiar dacă prețul din inventar s-a schimbat între timp (fără efect asupra vânzătorilor)
    if (l.kind === "PACKAGING" && currentUnitByLine) {
      const savedUnit = Math.round(l.lineTotalCents / l.quantity);
      const currentUnit = currentUnitByLine.get(l.id);
      if (Number.isInteger(currentUnit) && currentUnit !== savedUnit) {
        input.effectiveUnitPriceCents = savedUnit;
        if (savedUnit > currentUnit) input.aboveLabelConfirmed = true;
      }
      return input;
    }
    if (l.promoBps && l.promoFunding === "ARTFEST") input.discountBps = l.promoBps;
    else if (l.promoBps && l.promoFunding === "VENDOR") input.effectiveUnitPriceCents = l.unitListCents - Math.round((l.lineDiscountCents || 0) / l.quantity);
    return input;
  });
}

async function buildPosBody(db, r, chosen, now) {
  if (chosen.some((x) => !x.line.inventoryItemId || (x.line.kind === "PACKAGING" && !x.line.packagingId))) {
    throw new CatalogError(409, "line_unlinked", "O linie a rezervării nu mai este legată de inventar. Modifică rezervarea.");
  }
  // disponibilitatea curentă (fără rezervarea însăși), doar pentru verificare
  const cart = {
    items: chosen.filter((x) => x.line.kind === "PRODUCT").map((x) => ({ id: x.line.inventoryItemId, quantity: x.quantity })),
    packaging: chosen.filter((x) => x.line.kind === "PACKAGING").map((x) => ({ id: x.line.packagingId, quantity: x.quantity })),
  };
  const quote = await quoteCart({ db, now, cart, excludeReservationId: r.id });
  const partial = chosen.length < r.lines.length || chosen.some((x) => x.quantity < x.line.quantity);
  // prețul curent pe bucată al ambalajelor / accesoriilor (pentru a încasa prețul confirmat)
  const currentUnitByLine = new Map();
  for (const x of chosen) {
    if (x.line.kind !== "PACKAGING") continue;
    const q = quote.lines.find((l) => l.kind === "PACKAGING" && l.id === x.line.packagingId);
    if (q && q.quantity > 0) currentUnitByLine.set(x.line.id, Math.round(q.lineTotalCents / q.quantity));
  }
  return { quote, posLines: posLinesFor(chosen, currentUnitByLine), partial };
}

/** Previzualizarea vânzării POS a rezervării (calculul POS real, fără scrieri). */
export async function previewCheckout({ id, body = {}, db = prisma, now = new Date() }) {
  const r = await loadReservation(db, id);
  assertTransition(r, "checkout");
  const linked = await findLinkedSaleByKey(db, r);
  const chosen = chosenLines(r, body.lines);
  const built = await buildPosBody(db, r, chosen, now);
  const preview = await previewSale({ body: { lines: built.posLines }, db, now, excludeReservationId: r.id });
  const quoteTotal = built.quote.totals.totalCents;
  const savedFull = !built.partial ? r.totalCents : null;
  return {
    reservationId: r.id,
    reference: r.reference,
    partial: built.partial,
    linkedSaleId: linked?.id || null,
    changeNoticePending: r.changeNoticePending,
    expectedTotalCents: savedFull,
    catalogQuoteTotalCents: quoteTotal,
    posTotalCents: preview.totals?.totalPaidCents ?? null,
    priceDifference: savedFull !== null && preview.totals?.totalPaidCents !== savedFull,
    canConfirm: preview.canConfirm && built.quote.ok && !r.changeNoticePending,
    problems: [...(preview.problems || []), ...built.quote.problems],
    artfestCost: preview.artfestCost,
    lines: preview.lines,
    posLines: built.posLines,
  };
}

/**
 * Finalizarea prin POS (createSale). Cheia de idempotență e generată pe server și stabilă per
 * revizie: o reîncercare după o eroare de rețea întoarce aceeași vânzare (fără a doua încasare).
 */
export async function checkoutReservation({ id, body = {}, adminId, db = prisma, now = new Date() }) {
  const paymentMethod = String(body.paymentMethod || "");
  if (!["CASH", "CARD"].includes(paymentMethod)) {
    throw new CatalogError(400, "invalid_payment_method", "Alege metoda reală de plată: numerar sau card.", { fields: { paymentMethod: "CASH sau CARD." } });
  }
  const r = await loadReservation(db, id);
  if (r.status === "COMPLETED") throw new CatalogError(409, "already_completed", "Rezervarea este deja finalizată.", { saleId: r.saleId });
  assertTransition(r, "checkout");
  if (r.changeNoticePending) throw new CatalogError(409, "change_notice_pending", "Comunică întâi clientului modificările rezervării.");

  const key = saleKeyFor(r);
  // o vânzare creată cu altă revizie (eroare după vânzare, apoi modificare) => doar reconciliere
  const existing = await findLinkedSaleByKey(db, r);
  if (existing && existing.idempotencyKey !== key) {
    throw new CatalogError(409, "sale_exists_reconcile", "Există deja o vânzare POS pentru această rezervare. Folosește „Reconciliază”.", { saleId: existing.id });
  }
  // vânzarea acestei revizii există deja (legătura a eșuat după vânzare): doar o legăm, fără un nou
  // apel POS (o reîncercare cu altă metodă de plată / alte confirmări nu trebuie să încaseze din nou)
  if (existing) {
    const linked = await reconcileReservation({ id: r.id, adminId, db, now });
    return { ...linked, saleReplayed: true, saleId: existing.id };
  }

  const chosen = chosenLines(r, body.lines);
  const built = await buildPosBody(db, r, chosen, now);
  if (!built.quote.ok) {
    throw new CatalogError(409, "availability_conflict", "Unele produse nu mai sunt disponibile.", { problems: built.quote.problems });
  }
  const posBody = {
    lines: built.posLines,
    paymentMethod,
    note: `Rezervare online ${r.reference}`,
    ...(body.artfestCostConfirmed === true ? { artfestCostConfirmed: true } : {}),
  };
  if (!built.partial) {
    const preview = await previewSale({ body: { lines: built.posLines }, db, now, excludeReservationId: r.id });
    const posTotal = preview.totals?.totalPaidCents;
    if (posTotal !== r.totalCents && body.acceptPriceDifference !== true) {
      throw new CatalogError(409, "price_difference", "Totalul POS diferă de totalul comunicat clientului. Verifică și confirmă explicit.", {
        expectedTotalCents: r.totalCents,
        posTotalCents: posTotal,
      });
    }
  }

  // POS: garda, calculul, scăderea stocului și idempotența. Starea rezervării se reverifică și vânzarea se
  // leagă de rezervare în ACEEAȘI tranzacție, sub lock-ul POS (atomic față de anulare / expirare / altă
  // finalizare); bucățile proprii ale rezervării nu sunt blocate de protecția POS.
  let result;
  try {
    result = await createSale({
      body: posBody,
      idempotencyKey: key,
      adminId,
      db,
      now,
      reservation: {
        id: r.id,
        beforeSale: async (tx) => {
          // rândul rezervării blocat până la commit: expirarea „leneșă” (care nu ia lock-ul POS) așteaptă,
          // apoi nu mai găsește starea CONFIRMED => nu poate exista „vândut + expirat”
          if (typeof tx.$queryRaw === "function") await tx.$queryRaw`SELECT 1 FROM "ArtfestFairReservation" WHERE "id" = ${r.id} FOR UPDATE`;
          const cur = await tx.artfestFairReservation.findUnique({
            where: { id: r.id },
            select: { status: true, saleId: true, revision: true, changeNoticePending: true },
          });
          if (!cur || !TRANSITIONS.checkout.includes(cur.status) || cur.saleId) {
            throw new CatalogError(409, "invalid_status", "Rezervarea a fost modificată între timp (anulată, expirată sau finalizată). Reîncarcă.");
          }
          if (cur.revision !== r.revision || cur.changeNoticePending) {
            throw new CatalogError(409, "reservation_changed", "Rezervarea a fost modificată între timp. Reîncarcă și verifică.");
          }
        },
        afterSale: (tx, saleId) => linkSaleTx(tx, { r, saleId, paymentMethod, chosen, adminId, now, partial: built.partial }),
      },
    });
  } catch (error) {
    // cursă: altă cerere a creat între timp vânzarea cu aceeași cheie => reconciliere, nu a doua încasare
    if (error?.code === "idempotency_conflict" && (await findLinkedSaleByKey(db, r))) {
      const linked = await reconcileReservation({ id: r.id, adminId, db, now });
      return { ...linked, saleReplayed: true, saleId: linked.reservation.saleId };
    }
    throw error;
  }
  const sale = result.sale;
  // reîncercare (vânzarea exista deja cu aceeași cheie): legarea se face doar dacă lipsește
  if (result.replayed) await linkSale({ db, r, saleId: sale.id, paymentMethod: sale.paymentMethod || paymentMethod, chosen, adminId, now, partial: built.partial, replayed: true });
  invalidateCatalogCache();
  return { ...(await getReservation({ id: r.id, db, now })), saleReplayed: Boolean(result.replayed), saleId: sale.id };
}

/** Legarea vânzării de rezervare, în tranzacția primită (idempotentă: doar dacă nu e deja legată). */
async function linkSaleTx(tx, { r, saleId, paymentMethod, chosen, adminId, now, partial, replayed = false, reconciled = false }) {
  const qtyByLine = new Map((chosen || []).map((x) => [x.line.id, x.quantity]));
  const upd = await tx.artfestFairReservation.updateMany({
    where: { id: r.id, saleId: null },
    data: {
      status: "COMPLETED",
      saleId,
      paymentStatus: paymentMethod === "CARD" ? "PAID_CARD" : "PAID_CASH",
      completedAt: now,
      completedById: adminId || null,
      completedPartially: Boolean(partial),
    },
  });
  if (!upd.count) return;
  for (const l of r.lines) {
    const q = qtyByLine.has(l.id) ? qtyByLine.get(l.id) : chosen ? 0 : l.quantity;
    if (q) await tx.artfestFairReservationLine.update({ where: { id: l.id }, data: { completedQty: q } });
  }
  await writeEvent(tx, r.id, reconciled ? "RECONCILED" : "COMPLETED", {
    fromStatus: r.status,
    toStatus: "COMPLETED",
    actorUserId: adminId,
    data: { saleId, paymentMethod, partial: Boolean(partial), replayed },
  });
}

async function linkSale({ db, ...args }) {
  await db.$transaction((tx) => linkSaleTx(tx, args), FAIR_TX_OPTIONS);
}

/* ===================== eliberarea explicită din POS ===================== */

/**
 * Casierul vrea să vândă altcuiva bucăți rezervate online: eliberează EXPLICIT produsul din rezervarea
 * afectată (cu motiv, în istoricul rezervării). Linia produsului se scoate din rezervare; rezervarea
 * rămasă devine „modificată - de comunicat clientului” (nu poate fi finalizată până nu e anunțat
 * clientul). Dacă nu mai rămâne niciun cadou, rezervarea se ANULEAZĂ. Fără scrieri în inventar / vânzări.
 */
export async function releaseReservationItem({ id, body = {}, adminId, db = prisma, now = new Date(), notify = notifyAdminsAboutReservation }) {
  const reason = cleanText(body?.reason, 300);
  if (reason.length < 3) {
    throw new CatalogError(400, "reason_required", "Scrie motivul eliberării (apare în istoricul rezervării).", { fields: { reason: "Motivul este obligatoriu." } });
  }
  const inventoryItemId = String(body?.inventoryItemId || "");
  if (!inventoryItemId) throw new CatalogError(400, "invalid_fields", "Alege produsul de eliberat.", { fields: { inventoryItemId: "Obligatoriu." } });
  const pre = await loadReservation(db, id);
  const out = await db.$transaction(async (tx) => {
    await lockFairPos(tx, pre.fairId);
    await lockReservations(tx, pre.fairId);
    const r = await loadReservation(tx, id);
    if (!RESERVATION_OPEN_STATUSES.includes(r.status)) {
      throw new CatalogError(409, "invalid_status", "Rezervarea nu mai este activă (nu mai ține produsul).", { currentStatus: r.status });
    }
    await assertNoLinkedSale(tx, r);
    const line = r.lines.find((l) => l.inventoryItemId === inventoryItemId);
    if (!line) throw new CatalogError(404, "line_not_found", "Produsul nu face parte din această rezervare.");
    const rest = r.lines.filter((l) => l.id !== line.id);
    const cancel = !rest.some((l) => l.kind === "PRODUCT");
    const eventData = { inventoryItemId, lineId: line.id, title: line.titleSnapshot, quantity: line.quantity, reason, canceled: cancel };
    if (cancel) {
      const upd = await tx.artfestFairReservation.updateMany({
        where: { id: r.id, status: r.status },
        data: { status: "CANCELED", canceledAt: now, closedReason: `Produs eliberat la casă: ${reason}`.slice(0, 300) },
      });
      if (!upd.count) throw new CatalogError(409, "invalid_status", "Rezervarea a fost modificată între timp. Reîncarcă.");
      await writeEvent(tx, r.id, "RELEASED_AT_POS", { fromStatus: r.status, toStatus: "CANCELED", actorUserId: adminId, data: eventData });
      return { r, canceled: true };
    }
    // totalurile din liniile rămase, cu prețurile deja comunicate clientului (fără recalculare)
    const packagingIds = rest.filter((l) => l.kind === "PACKAGING" && l.packagingId).map((l) => l.packagingId);
    const kinds = new Map(
      packagingIds.length ? (await tx.artfestFairCatalogPackaging.findMany({ where: { id: { in: packagingIds } }, select: { id: true, kind: true } })).map((p) => [p.id, p.kind]) : []
    );
    const totals = totalsOf(
      rest.map((l) => ({
        kind: l.kind,
        packagingKind: l.kind === "PACKAGING" ? kinds.get(l.packagingId) || "BAG" : null,
        quantity: l.quantity,
        lineListCents: l.lineListCents,
        lineDiscountCents: l.lineDiscountCents,
        lineTotalCents: l.lineTotalCents,
      }))
    );
    await tx.artfestFairReservationLine.delete({ where: { id: line.id } });
    await tx.artfestFairReservation.update({
      where: { id: r.id },
      data: { ...totalsColumns(totals), revision: { increment: 1 }, changeNoticePending: true },
    });
    await writeEvent(tx, r.id, "RELEASED_AT_POS", { actorUserId: adminId, data: { ...eventData, totalCents: { from: r.totalCents, to: totals.totalCents } } });
    return { r, canceled: false };
  }, FAIR_TX_OPTIONS);
  invalidateCatalogCache();
  if (out.canceled) await notify({ db, kind: "canceled", reservation: out.r });
  return { ...(await getReservation({ id: out.r.id, db, now })), released: true, canceled: out.canceled };
}

/** Reconcilierea: vânzarea POS există (după cheie), dar rezervarea nu a fost actualizată. */
export async function reconcileReservation({ id, adminId, db = prisma, now = new Date() }) {
  const r = await loadReservation(db, id);
  if (r.saleId) return getReservation({ id: r.id, db, now });
  const sale = await findLinkedSaleByKey(db, r);
  if (!sale) throw new CatalogError(404, "no_sale", "Nu există o vânzare POS pentru această rezervare.");
  const saleLines = await db.artfestFairSaleLine.findMany({ where: { saleId: sale.id }, select: { inventoryItemId: true, quantity: true } });
  const soldByItem = new Map(saleLines.map((l) => [l.inventoryItemId, l.quantity]));
  const chosen = r.lines.map((l) => ({ line: l, quantity: Math.min(l.quantity, soldByItem.get(l.inventoryItemId) || 0) })).filter((x) => x.quantity > 0);
  const partial = chosen.length < r.lines.length || chosen.some((x) => x.quantity < x.line.quantity);
  await linkSale({ db, r, saleId: sale.id, paymentMethod: sale.paymentMethod, chosen, adminId, now, partial, reconciled: true });
  invalidateCatalogCache();
  return getReservation({ id: r.id, db, now });
}

/* ===================== păstrarea datelor ===================== */

/**
 * Anonimizarea rezervărilor încheiate de cel puțin `days` zile: numele, telefonul și observațiile
 * libere se șterg; rămân numărul, liniile, sumele și legătura cu vânzarea (evidența contabilă e în
 * vânzarea POS). Implicit doar simulare.
 */
export async function anonymizeReservations({ db = prisma, now = new Date(), days = 90, apply = false } = {}) {
  const before = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const rows = await db.artfestFairReservation.findMany({
    where: { anonymizedAt: null, status: { in: ["COMPLETED", "CANCELED", "REJECTED", "EXPIRED"] }, updatedAt: { lt: before } },
    select: { id: true },
  });
  if (!apply) return { dryRun: true, count: rows.length };
  for (const r of rows) {
    await db.artfestFairReservation.update({
      where: { id: r.id },
      data: { customerName: null, customerPhone: null, phoneHash: null, customerNotes: null, wrapNotes: null, anonymizedAt: now },
    });
    await writeEvent(db, r.id, "ANONYMIZED", {});
  }
  return { dryRun: false, count: rows.length };
}

export { totalsOf };
