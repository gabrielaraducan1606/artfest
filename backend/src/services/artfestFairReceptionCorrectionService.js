// backend/src/services/artfestFairReceptionCorrectionService.js
//
// Târgul Artfest - „Corectează recepția” (doar Admin, linii deja recepționate).
//
//   NOT_SENT  bucata nu a fost trimisă: receivedQty și availableQty scad (ADJUSTMENT_OUT);
//   DAMAGED   bucata a ajuns, dar nu se vinde: damagedQty crește, availableQty scade (DAMAGED);
//             receivedQty rămâne, iar bucata se poate returna ca deteriorată.
//
// Se corectează DOAR bucățile disponibile și neprinse într-un retur în pregătire, deci vândutele
// și returnatele nu pot fi atinse. Nu se scriu vânzări, prețuri sau deconturi.
//
// Stocul ONLINE se atinge doar pentru NOT_SENT, doar cu restockOnline = true, și doar în limita
// bucăților scăzute din el la trimiterea inventarului (rezervarea liniei), prin aceeași eliberare ca la
// anularea unei linii (releaseOnlineStock). Bucățile eliberate se contorizează în onlineReleasedQty, deci
// confirmarea returului nu le mai poate readăuga (restoreCap). Anularea corecției le retrage din stocul
// online sau, dacă au fost vândute între timp, este refuzată integral.
//
// Recepția inițială rămâne în mișcarea RECEIVED; istoricul e în evenimente (lib/fairReceptionCorrections).
//
// Lock-uri, în ordinea comună: înscrierea (serializează cu retururile și anularea participării),
// produsul (editorii stocului online), târgul (POS și rezervările /cadou), apoi linia.

import { prisma } from "../db.js";
import { FAIR_TX_OPTIONS } from "../config/artfestFair.js";
import {
  CORRECTION_KIND,
  CORRECTION_REASONS,
  CORRECTION_UNDO_KIND,
  EMPTY_CORRECTIONS,
  loadCorrections,
} from "../lib/fairReceptionCorrections.js";
import { isManualFairItem } from "../lib/artfestFairManualItem.js";
import { loadReservationHolds } from "../lib/fairReservationHolds.js";
import { FairError, ensureFair } from "./artfestFairService.js";
import { lockRegistration } from "./artfestFairCancellationService.js";
import { damagedPending } from "./artfestFairReturnService.js";
import {
  assertReservationsConfirmed,
  cleanText,
  getAdminInventoryLine,
  lockFairStock,
  lockLine,
  releaseOnlineStock,
  requireIdempotencyKey,
  writeEvent,
} from "./artfestFairReceptionService.js";
import { lockProductForFair } from "./fairProductLock.js";

const NOTE_LIMIT = 1000;
const undoMovementKey = (correctionId) => `correction-undo:${correctionId}`;

// bucăți prinse în retururi către vendor încă în pregătire
async function heldInPreparing(db, itemId) {
  const lines = await db.artfestFairReturnLine.findMany({ where: { inventoryItemId: itemId } });
  if (!lines.length) return { stock: 0, damaged: 0 };
  const preparing = await db.artfestFairReturn.findMany({
    where: { id: { in: [...new Set(lines.map((l) => l.returnId))] }, status: "PREPARING" },
    select: { id: true },
  });
  const ids = new Set(preparing.map((r) => r.id));
  const held = lines.filter((l) => ids.has(l.returnId));
  return {
    stock: held.reduce((sum, l) => sum + (l.qtyFromStock || 0), 0),
    damaged: held.reduce((sum, l) => sum + (l.qtyDamaged || 0), 0),
  };
}

const quantities = (line) => ({ receivedQty: line.receivedQty, damagedQty: line.damagedQty, availableQty: line.availableQty });

// linia, recitită sub lock-uri; doar liniile recepționate ale târgului activ
async function lockCorrectableLine(tx, id, fair) {
  const found = await tx.artfestFairInventoryItem.findUnique({
    where: { id: String(id || "") },
    select: { id: true, fairId: true, registrationId: true, productId: true },
  });
  if (!found) throw new FairError(404, "inventory_item_not_found", "Linia de inventar nu a fost găsită.");
  if (found.fairId !== fair.id) throw new FairError(409, "barcode_other_fair", "Produsul nu aparține târgului activ.");
  if (found.registrationId) await lockRegistration(tx, found.registrationId);
  if (found.productId) await lockProductForFair(tx, found.productId);
  await lockFairStock(tx, fair.id);
  await lockLine(tx, found.id);
  return tx.artfestFairInventoryItem.findUnique({ where: { id: found.id } });
}

function assertReceived(line) {
  if (line.status !== "RECEIVED") {
    throw new FairError(409, "not_correctable", "Doar produsele recepționate și încă deschise pot fi corectate.", {
      currentStatus: line.status,
    });
  }
}

// gardă pe valorile citite: orice modificare între timp => nimic nu se scrie
async function applyQuantities(tx, line, data) {
  const res = await tx.artfestFairInventoryItem.updateMany({
    where: {
      id: line.id,
      status: "RECEIVED",
      receivedQty: line.receivedQty,
      damagedQty: line.damagedQty,
      availableQty: line.availableQty,
    },
    data,
  });
  if (res.count !== 1) throw new FairError(409, "inventory_conflict", "Stocul s-a modificat între timp. Încearcă din nou.");
}

/* ===================== Stocul online (doar netrimise) ===================== */

const ONLINE_PRODUCT_SELECT = { id: true, title: true, readyQty: true, availability: true, stockScope: true };

const loadOnlineProduct = (db, line) =>
  line.productId ? db.product.findUnique({ where: { id: line.productId }, select: ONLINE_PRODUCT_SELECT }) : null;

/*
 * Se pot readăuga online bucăți netrimise ale liniei? openQty = bucățile scăzute din stocul online
 * pentru târg și nerevenite încă (unicat: 1). Opțiunile produsului (culoare etc.) folosesc stocul comun
 * Product.readyQty, același din care s-a făcut rezervarea; produsele cu stoc SEPARAT pe variante nu pot
 * intra în inventarul târgului, iar dacă un produs a devenit așa ulterior, nu ghicim varianta.
 */
function onlineRestockState(line, product) {
  const no = (message) => ({ available: false, message, openQty: 0, currentQty: null });
  if (isManualFairItem(line)) return no("Produs adăugat manual: nu are corespondent în magazinul online.");
  if (!product) return no("Produsul nu mai există în magazinul online.");
  const forced = line.onlineReservationMode === "FORCED_UNAVAILABLE";
  if (!forced && line.onlineReservationMode !== "TRANSFERRED") {
    return no("Pentru acest produs nu s-a scăzut nimic din stocul online la trimitere.");
  }
  const openQty =
    line.onlineReleasedAt || line.onlineRestoredAt
      ? 0
      : forced
        ? 1
        : Math.max(0, (line.onlineReservedQty || 0) - (line.onlineReleasedQty || 0));
  if (openQty === 0) return no("Bucățile rezervate pentru târg au revenit deja în stocul online.");
  if (product.stockScope === "VARIANT") {
    return no("Produsul are acum stoc separat pe variante. Vânzătorul actualizează manual stocul variantei.");
  }
  const restorable = forced
    ? product.availability === "SOLD_OUT"
    : product.readyQty !== null && product.readyQty !== undefined && ["READY", "SOLD_OUT"].includes(product.availability);
  if (!restorable) return no("Stocul online al produsului a fost schimbat între timp. Vânzătorul îl actualizează manual.");
  return { available: true, message: null, openQty, currentQty: product.readyQty ?? null };
}

/*
 * Câte dintre bucățile corectate revin online: rezervarea rămasă trebuie să acopere în continuare tot ce
 * a ajuns fizic (recepționat + refuzat). Bucățile trimise peste cele declarate nu au fost scăzute online.
 */
export function restockableQty({ openQty, receivedQty, rejectedQty, quantity }) {
  return Math.max(0, Math.min(quantity, openQty - (rejectedQty || 0) - (receivedQty - quantity)));
}

const productState = (p) => ({ readyQty: p?.readyQty ?? null, availability: p?.availability ?? null });

// readaugă `quantity` bucăți; întoarce datele pentru linie + ce se scrie în istoric
async function restockOnline(tx, line, quantity, { actorUserId, now }) {
  const product = await loadOnlineProduct(tx, line);
  const state = onlineRestockState(line, product);
  const qty = state.available
    ? restockableQty({ openQty: state.openQty, receivedQty: line.receivedQty, rejectedQty: line.rejectedQty, quantity })
    : 0;
  const unavailable = (message) =>
    new FairError(409, "online_restock_unavailable", `Stocul online nu poate fi actualizat. ${message} Debifează opțiunea ca să salvezi doar corecția.`, {
      fields: { restockOnline: message },
    });
  if (qty < 1) throw unavailable(state.message || "Bucățile corectate nu au fost scăzute din stocul online.");

  const forced = line.onlineReservationMode === "FORCED_UNAVAILABLE";
  const { releasedQty } = await releaseOnlineStock(
    tx,
    forced ? line : { ...line, onlineReservedQty: qty, onlineReleasedQty: 0 },
    { actorUserId, now }
  );
  if (releasedQty !== qty) throw unavailable("Produsul a fost modificat între timp.");
  return {
    lineData: forced
      ? { onlineReleasedAt: now }
      : { onlineReleasedQty: { increment: qty }, ...(qty === state.openQty ? { onlineReleasedAt: now } : {}) },
    online: { qty, mode: line.onlineReservationMode, before: productState(product), after: productState(await loadOnlineProduct(tx, line)) },
  };
}

/*
 * Inversul, la anularea corecției: bucățile ies din stocul online și redevin rezervate pentru târg.
 * Dacă s-au vândut / comandat online între timp, nu se face nimic (nici parțial): altfel aceeași bucată
 * s-ar vinde și online, și la târg. Comenzile scad stocul la plasare, deci și cele neplătite contează.
 */
async function withdrawOnline(tx, line, correction, { actorUserId, now }) {
  const { online } = correction.after;
  const product = await loadOnlineProduct(tx, line);
  const refuse = (detail) =>
    new FairError(
      409,
      "online_stock_already_used",
      `Corecția nu poate fi anulată: ${detail} Nu s-a modificat nimic.`
    );
  if (!product) throw refuse("produsul nu mai există în magazinul online.");

  if (online.mode === "FORCED_UNAVAILABLE") {
    // unicatul cu stoc neurmărit nu scade la comandă => verificăm și comenzile
    const ordered = await tx.shipmentItem.findFirst({
      where: {
        productId: product.id,
        shipment: { is: { order: { is: { createdAt: { gte: correction.createdAt }, status: { not: "CANCELLED" } } } } },
      },
      select: { id: true },
    });
    if (ordered) throw refuse("produsul unicat readăugat online a fost comandat între timp.");
    const unchanged = product.availability === online.after.availability && (product.readyQty ?? null) === online.after.readyQty;
    const forcedQty = online.after.readyQty === null ? null : 0;
    const res = unchanged
      ? await tx.product.updateMany({
          where: { id: product.id, availability: online.after.availability, readyQty: online.after.readyQty, stockScope: { not: "VARIANT" } },
          data: { availability: "SOLD_OUT", readyQty: forcedQty },
        })
      : { count: 0 };
    if (res.count !== 1) throw refuse("stocul online al produsului s-a schimbat de la readăugare (vânzare sau modificare făcută de vânzător).");
    const after = { availability: "SOLD_OUT", readyQty: forcedQty };
    await writeEvent(tx, line, "ONLINE_STOCK_RESERVED", { before: productState(product), after: { ...after, mode: online.mode }, note: "correction_undone", actorUserId });
    return {
      lineData: {
        onlineReleasedAt: null,
        onlineReservedAt: now,
        // starea de refăcut la retur = cea de acum (include comenzile anulate cât timp era la târg)
        onlinePrevAvailability: product.availability,
        onlinePrevReadyQty: product.readyQty ?? null,
        onlineDeferredRestoreQty: 0,
      },
      online: { qty: online.qty, mode: online.mode, before: productState(product), after },
    };
  }

  const res = await tx.product.updateMany({
    where: { id: product.id, availability: "READY", readyQty: { gte: online.qty }, stockScope: { not: "VARIANT" } },
    data: { readyQty: { decrement: online.qty } },
  });
  if (res.count !== 1) {
    throw refuse(
      `cele ${online.qty} buc. readăugate online nu mai sunt disponibile (stoc online acum: ${product.readyQty ?? "neurmărit"}). Au fost vândute, rezervate prin comenzi sau stocul a fost modificat.`
    );
  }
  await tx.product.updateMany({ where: { id: product.id, readyQty: 0, availability: "READY" }, data: { availability: "SOLD_OUT" } });
  const after = productState(await loadOnlineProduct(tx, line));
  await writeEvent(tx, line, "ONLINE_STOCK_RESERVED", {
    before: productState(product),
    after: { ...after, mode: online.mode, reservedQty: online.qty },
    note: "correction_undone",
    actorUserId,
  });
  return {
    lineData: { onlineReleasedQty: { decrement: online.qty }, onlineReleasedAt: null },
    online: { qty: online.qty, mode: online.mode, before: productState(product), after },
  };
}

function parseOptionalNote(value) {
  try {
    return cleanText(value, NOTE_LIMIT);
  } catch {
    throw new FairError(400, "text_too_long", `Observațiile pot avea maximum ${NOTE_LIMIT} de caractere.`, {
      fields: { note: "Text prea lung." },
    });
  }
}

/* ===================== Fereastra „Corectează recepția” ===================== */

export async function getReceptionCorrections({ id, db = prisma }) {
  const item = await getAdminInventoryLine({ id, db });
  const line = await db.artfestFairInventoryItem.findUnique({ where: { id: item.id } });
  const [held, holds, corrections, product] = await Promise.all([
    heldInPreparing(db, line.id),
    loadReservationHolds(db, { fairId: line.fairId, itemIds: [line.id] }),
    loadCorrections(db, [line.id]),
    loadOnlineProduct(db, line),
  ]);
  const { entries } = corrections.get(line.id) || EMPTY_CORRECTIONS;

  const actorIds = [...new Set(entries.flatMap((c) => [c.actorUserId, c.undone?.actorUserId]).filter(Boolean))];
  const actors = actorIds.length
    ? await db.user.findMany({
        where: { id: { in: actorIds } },
        select: { id: true, email: true, firstName: true, lastName: true, name: true },
      })
    : [];
  const names = new Map(
    actors.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.name || u.email || null])
  );

  const open = line.status === "RECEIVED" && item.belongsToActiveFair !== false;
  const undoableDamaged = damagedPending(line) - held.damaged;
  return {
    item,
    // cât se poate corecta acum: disponibil minus bucățile din retururile în pregătire
    correctableQty: open ? Math.max(0, line.availableQty - held.stock) : 0,
    heldInReturnsQty: held.stock,
    // rezervările online (/cadou) nu blochează corecția, dar cer confirmare dacă rămân fără acoperire
    reservedOnlineQty: holds.get(line.id)?.qty || 0,
    reservations: holds.get(line.id)?.reservations || [],
    // „Readaugă cantitatea în stocul online”: doar pentru NOT_SENT
    onlineRestock: onlineRestockState(line, product),
    reasons: Object.entries(CORRECTION_REASONS).map(([value, label]) => ({ value, label })),
    corrections: entries
      .map((c) => ({
        ...c,
        actorName: names.get(c.actorUserId) || null,
        undone: c.undone ? { ...c.undone, actorName: names.get(c.undone.actorUserId) || null } : null,
        canUndo: open && !c.undone && (c.reason !== "DAMAGED" || c.quantity <= undoableDamaged),
      }))
      .reverse(),
  };
}

/* ===================== Corecția ===================== */

export async function correctReception({ id, body = {}, idempotencyKey, adminId, db = prisma, now = new Date() }) {
  const key = `${requireIdempotencyKey(idempotencyKey)}:CORRECTION`;
  const reason = String(body.reason || "").trim();
  const quantity = Number(body.quantity);
  const note = parseOptionalNote(body.note);
  const withRestock = body.restockOnline === true;

  const fields = {};
  if (!Object.hasOwn(CORRECTION_REASONS, reason)) fields.reason = "Alege motivul corecției.";
  if (!Number.isInteger(quantity) || quantity < 1) fields.quantity = "Introdu un număr întreg, cel puțin 1.";
  if (withRestock && reason !== "NOT_SENT") fields.restockOnline = "Doar produsele netrimise pot reveni în stocul online.";
  if (Object.keys(fields).length) throw new FairError(400, "invalid_correction", "Verifică datele corecției.", { fields });

  const fair = await ensureFair(db);
  const replayed = await db.$transaction(async (tx) => {
    const line = await lockCorrectableLine(tx, id, fair);

    // aceeași operație retrimisă (dublu click, retry de rețea)
    const previous = await tx.artfestFairStockMovement.findUnique({ where: { idempotencyKey: key }, select: { inventoryItemId: true } });
    if (previous) {
      if (previous.inventoryItemId !== line.id) {
        throw new FairError(409, "idempotency_conflict", "Cheia operației a fost folosită pentru alt produs.");
      }
      return true;
    }
    assertReceived(line);

    // altcineva a corectat linia după deschiderea ferestrei (vânzările nu schimbă aceste cantități)
    const stale = (expected, current) => expected !== undefined && expected !== null && Number(expected) !== current;
    if (stale(body.expectedReceivedQty, line.receivedQty) || stale(body.expectedDamagedQty, line.damagedQty)) {
      throw new FairError(409, "correction_stale", "Recepția a fost corectată între timp. Verifică noile cantități și încearcă din nou.");
    }

    const held = await heldInPreparing(tx, line.id);
    const max = Math.max(0, line.availableQty - held.stock);
    if (quantity > max) {
      throw new FairError(
        409,
        "insufficient_available",
        held.stock > 0
          ? `Poți corecta cel mult ${max} buc.; ${held.stock} buc. sunt într-un retur în pregătire. Modifică întâi returul.`
          : `Poți corecta cel mult ${max} buc. (cantitatea disponibilă în stoc). Bucățile vândute sau returnate nu se corectează.`,
        { fields: { quantity: `Maximum ${max} buc.` } }
      );
    }

    const reservations = await assertReservationsConfirmed(tx, line, {
      quantity,
      heldQty: held.stock,
      confirmedQty: body.confirmedReservedQty,
    });

    const notSent = reason === "NOT_SENT";
    const restock = withRestock ? await restockOnline(tx, line, quantity, { actorUserId: adminId || null, now }) : null;
    await applyQuantities(tx, line, {
      availableQty: { decrement: quantity },
      ...(notSent ? { receivedQty: { decrement: quantity } } : { damagedQty: { increment: quantity } }),
      ...restock?.lineData,
    });
    const movement = await tx.artfestFairStockMovement.create({
      data: {
        inventoryItemId: line.id,
        fairId: line.fairId,
        vendorId: line.vendorId,
        type: notSent ? "ADJUSTMENT_OUT" : "DAMAGED",
        quantity,
        // vizibil vânzătorului; observațiile rămân doar în istoricul Admin
        reason: CORRECTION_REASONS[reason],
        actorUserId: adminId || null,
        idempotencyKey: key,
      },
    });
    await writeEvent(tx, line, "UPDATED", {
      before: quantities(line),
      after: {
        kind: CORRECTION_KIND,
        reason,
        quantity,
        movementId: movement.id,
        receivedQty: line.receivedQty - (notSent ? quantity : 0),
        damagedQty: line.damagedQty + (notSent ? 0 : quantity),
        availableQty: line.availableQty - quantity,
        ...(restock ? { online: restock.online } : {}),
        ...(reservations.uncoveredQty > 0 ? { reservations } : {}),
      },
      note,
      actorUserId: adminId || null,
    });
    return false;
  }, FAIR_TX_OPTIONS);

  return { replayed, ...(await getReceptionCorrections({ id, db })) };
}

/* ===================== Anularea unei corecții greșite ===================== */

/*
 * Corecția inițială rămâne în istoric; se scrie operațiunea inversă. Cheia mișcării conține
 * id-ul corecției => o corecție se poate anula o singură dată, inclusiv la cereri simultane.
 */
export async function undoReceptionCorrection({ id, correctionId, body = {}, idempotencyKey, adminId, db = prisma, now = new Date() }) {
  const key = requireIdempotencyKey(idempotencyKey);
  const note = parseOptionalNote(body.note);
  if (!note || note.length < 3) {
    throw new FairError(400, "undo_reason_required", "Motivul anulării corecției este obligatoriu.", { fields: { note: "Scrie motivul." } });
  }

  const fair = await ensureFair(db);
  const replayed = await db.$transaction(async (tx) => {
    const line = await lockCorrectableLine(tx, id, fair);
    const correction = await tx.artfestFairInventoryEvent.findUnique({ where: { id: String(correctionId || "") } });
    if (!correction || correction.inventoryItemId !== line.id || correction.after?.kind !== CORRECTION_KIND) {
      throw new FairError(404, "correction_not_found", "Corecția nu a fost găsită.");
    }

    const movementKey = undoMovementKey(correction.id);
    const done = await tx.artfestFairStockMovement.findUnique({ where: { idempotencyKey: movementKey }, select: { id: true } });
    if (done) {
      const sameRequest = await tx.artfestFairInventoryEvent.findFirst({
        where: { inventoryItemId: line.id, type: "UPDATED", after: { path: ["idempotencyKey"], equals: key } },
      });
      if (sameRequest?.after?.correctionId === correction.id) return true;
      throw new FairError(409, "correction_already_undone", "Corecția a fost deja anulată.");
    }
    assertReceived(line);

    const { reason, quantity } = correction.after;
    const notSent = reason === "NOT_SENT";
    if (!notSent) {
      const held = await heldInPreparing(tx, line.id);
      if (quantity > damagedPending(line) - held.damaged) {
        throw new FairError(
          409,
          "damaged_already_returned",
          "Corecția nu mai poate fi anulată: bucățile deteriorate au fost returnate sau sunt într-un retur în pregătire."
        );
      }
    }

    const withdrawal = correction.after.online ? await withdrawOnline(tx, line, correction, { actorUserId: adminId || null, now }) : null;
    await applyQuantities(tx, line, {
      availableQty: { increment: quantity },
      ...(notSent ? { receivedQty: { increment: quantity } } : { damagedQty: { decrement: quantity } }),
      ...withdrawal?.lineData,
    });
    const movement = await tx.artfestFairStockMovement.create({
      data: {
        inventoryItemId: line.id,
        fairId: line.fairId,
        vendorId: line.vendorId,
        type: "ADJUSTMENT_IN",
        quantity,
        reason: `Corecție anulată (${CORRECTION_REASONS[reason]})`,
        actorUserId: adminId || null,
        idempotencyKey: movementKey,
      },
    });
    await writeEvent(tx, line, "UPDATED", {
      before: quantities(line),
      after: {
        kind: CORRECTION_UNDO_KIND,
        correctionId: correction.id,
        reason,
        quantity,
        movementId: movement.id,
        idempotencyKey: key,
        receivedQty: line.receivedQty + (notSent ? quantity : 0),
        damagedQty: line.damagedQty - (notSent ? 0 : quantity),
        availableQty: line.availableQty + quantity,
        ...(withdrawal ? { online: withdrawal.online } : {}),
      },
      note,
      actorUserId: adminId || null,
    });
    return false;
  }, FAIR_TX_OPTIONS);

  return { replayed, ...(await getReceptionCorrections({ id, db })) };
}
