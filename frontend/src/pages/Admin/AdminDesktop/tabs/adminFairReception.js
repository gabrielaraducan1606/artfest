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
