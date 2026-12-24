// src/pages/Admin/AdminDesktop/tabs/adminFairReception.js
//
// Admin → Târg → Recepție: logica fără React (testabilă cu node --test) pentru butonul
// „Recepționează” de pe rândurile tabelului. Eligibilitatea NU se calculează aici: e exact
// cea a fișei produsului (actions.canReceive de la server + produs din târgul activ).

/*
 * Ce arată coloana „Acțiune” pe un rând:
 *  - { kind: "receive" }  - același criteriu ca formularul din fișă: butonul „Recepționează”;
 *  - { kind: "received" } - deja recepționat / refuzat: starea, fără a doua recepție;
 *  - { kind: "none" }     - altfel: nimic.
 */
export function rowReceiveAction(row) {
  if (!row) return { kind: "none", text: "" };
  if (row.status === "RECEIVED") return { kind: "received", text: "Recepționat" };
  if (row.status === "REJECTED") return { kind: "received", text: "Refuzat la recepție" };
  if (row.actions?.canReceive && row.belongsToActiveFair !== false) return { kind: "receive", text: "" };
  return { kind: "none", text: "" };
}

/*
 * După o recepție din tabel: rândul rămâne pe loc, actualizat cu linia întoarsă de server
 * (cantitate primită + status nou => „Recepționat” în locul butonului), chiar dacă filtrul
 * „De recepționat” nu l-ar mai include; numărătorile vin proaspete de la server.
 */
export function replaceRow(list, item, counts) {
  if (!item) return list;
  const items = (list?.items || []).map((row) => (row.id === item.id ? item : row));
  return { ...list, items, counts: counts || list?.counts || {} };
}

/* ===================== Corectează recepția ===================== */

// statusul afișat: o linie din care, după corecție, nu a ajuns nimic nu mai apare „Recepționat”
export function receptionStatusLabel(row, labels) {
  if (row?.fullyNotSent) return "Netrimis de vânzător";
  return labels[row?.status] || row?.status || "";
}

// eticheta suplimentară pentru corecțiile parțiale / deteriorate
export function correctionSummary(row) {
  const parts = [];
  if (row?.notSentQty > 0) parts.push(`${row.notSentQty} netrimise`);
  if (row?.damagedQty > 0) parts.push(`${row.damagedQty} deteriorate`);
  return parts.join(" · ");
}

const parseQuantity = (value) => {
  const text = String(value ?? "").trim();
  return /^\d+$/.test(text) ? Number(text) : NaN;
};

// cantitățile după corecție (doar pentru afișare) sau null dacă formularul nu e valid
export function correctionPreview({ quantity, reason }, data) {
  const qty = parseQuantity(quantity);
  if (!reason || !(qty >= 1 && qty <= data.correctableQty)) return null;
  const { receivedQty, damagedQty, availableQty } = data.item;
  return {
    receivedQty: reason === "NOT_SENT" ? receivedQty - qty : receivedQty,
    damagedQty: reason === "DAMAGED" ? damagedQty + qty : damagedQty,
    availableQty: availableQty - qty,
  };
}

/*
 * Câte bucăți netrimise ar reveni în stocul online (aceeași regulă ca restockableQty de pe server, care
 * decide): rezervarea rămasă acoperă în continuare ce a ajuns fizic. 0 = bifa nu se poate folosi.
 */
export function onlineRestockQty({ quantity, reason }, data) {
  const preview = correctionPreview({ quantity, reason }, data);
  if (reason !== "NOT_SENT" || !preview || !data.onlineRestock?.available) return 0;
  return Math.max(0, Math.min(parseQuantity(quantity), data.onlineRestock.openQty - (data.item.rejectedQty || 0) - preview.receivedQty));
}

// bucăți rezervate online care ar rămâne fără stoc după corecție => cer confirmare explicită
export function uncoveredReservations({ quantity, reason }, data) {
  const preview = correctionPreview({ quantity, reason }, data);
  if (!preview || !data.reservedOnlineQty) return 0;
  return Math.max(0, data.reservedOnlineQty - Math.max(0, preview.availableQty - (data.heldInReturnsQty || 0)));
}

/*
 * Corpul cererii sau erorile pe câmpuri. expected* = cantitățile văzute de administrator: dacă altcineva
 * a corectat linia între timp, serverul refuză în loc să aplice corecția de două ori.
 */
export function correctionPayload({ quantity, reason, note, restockOnline = false, confirmReservations = false }, data) {
  const qty = parseQuantity(quantity);
  const fields = {};
  if (!(qty >= 1 && qty <= data.correctableQty)) fields.quantity = `Introdu un număr întreg între 1 și ${data.correctableQty}.`;
  if (!data.reasons.some((r) => r.value === reason)) fields.reason = "Alege motivul corecției.";
  const uncovered = uncoveredReservations({ quantity, reason }, data);
  if (uncovered > 0 && !confirmReservations) fields.reservations = "Confirmă că ai înțeles efectul asupra rezervărilor.";
  if (Object.keys(fields).length) return { fields };
  return {
    body: {
      quantity: qty,
      reason,
      note: String(note || "").trim(),
      ...(restockOnline && onlineRestockQty({ quantity, reason }, data) > 0 ? { restockOnline: true } : {}),
      ...(uncovered > 0 ? { confirmedReservedQty: data.reservedOnlineQty } : {}),
      expectedReceivedQty: data.item.receivedQty,
      expectedDamagedQty: data.item.damagedQty,
    },
  };
}
