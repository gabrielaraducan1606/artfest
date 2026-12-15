// src/pages/Admin/AdminDesktop/tabs/AdminFairReservationsPanel.jsx
//
// Admin -> Târg Artfest -> Rezervări online. Gestionare MANUALĂ: o solicitare nu blochează stocul;
// confirmarea verifică disponibilitatea și cere punerea fizică deoparte (POS-ul nu protejează automat
// rezervările); finalizarea trece prin POS (createSale), cu cheie stabilă generată pe server.
// Rezervările NU sunt vânzări: valoarea lor se afișează separat.

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "react-router-dom";
import { api } from "../../../../lib/api";
import styles from "./AdminFairCatalog.module.css";
import {
  ACTIONS_BY_STATUS,
  CATALOG_API,
  PAYMENT_METHOD_LABEL,
  PAYMENT_STATUS_LABEL,
  RES_FILTERS,
  RES_STATUS_LABEL,
  customerMessage,
  dateRo,
  dateTimeRo,
  errorText,
  fromLocalInput,
  lei,
  resEventText,
  toLocalInput,
  whatsappLink,
} from "./adminFairCatalog.js";
import { UPDATE_STATUS_LABEL, blockedText, updateBody, updateLineNote } from "./reservationUpdatePreview.js";

const R_API = `${CATALOG_API}/reservations`;

/** Liniile rezervării: întâi cadourile, apoi accesoriile / ambalajele (cu titlu de grup). */
function groupedLines(lines = []) {
  const gifts = lines.filter((l) => l.kind !== "PACKAGING");
  const extras = lines.filter((l) => l.kind === "PACKAGING");
  return [
    ...(extras.length ? [{ group: `Cadouri (${gifts.length})` }] : []),
    ...gifts,
    ...(extras.length ? [{ group: `Accesorii și ambalaje Artfest (${extras.length})` }, ...extras] : []),
  ];
}

function Totals({ totals }) {
  return (
    <div className={styles.totalsBox}>
      <div>
        <span>Cadouri</span>
        <span>{lei(totals.productsListCents)}</span>
      </div>
      {totals.productsDiscountCents ? (
        <div>
          <span>Reducere</span>
          <span>−{lei(totals.productsDiscountCents)}</span>
        </div>
      ) : null}
      <div>
        <span>Pungi și accesorii (Artfest)</span>
        <span>{lei(totals.bagsCents)}</span>
      </div>
      <div>
        <span>Împachetare (Artfest)</span>
        <span>{lei(totals.wrapCents)}</span>
      </div>
      <div className={styles.grand}>
        <span>Total</span>
        <span>{lei(totals.totalCents)}</span>
      </div>
    </div>
  );
}

function StatusPills({ r }) {
  return (
    <>
      <span className={r.status === "COMPLETED" ? styles.pillOn : r.status === "PENDING" ? styles.pillWarn : styles.pill}>{RES_STATUS_LABEL[r.status]}</span>
      <span className={r.paymentStatus === "UNPAID" ? styles.pillOff : styles.pillOn}>{PAYMENT_STATUS_LABEL[r.paymentStatus]}</span>
      {r.isNew ? <span className={styles.pillWarn}>nouă</span> : null}
      {r.changeNoticePending ? <span className={styles.pillWarn}>modificare de comunicat</span> : null}
      {r.conflict ? <span className={styles.pillWarn}>conflict stoc</span> : null}
      {r.holdLapsed ? <span className={styles.pillWarn}>nu mai ține stocul</span> : null}
    </>
  );
}

/* ===================== finalizare prin POS ===================== */

function CheckoutDialog({ r, onClose, onDone }) {
  const productAndPack = r.lines;
  const [qty, setQty] = useState(() => Object.fromEntries(productAndPack.map((l) => [l.id, l.quantity])));
  const [paymentMethod, setPaymentMethod] = useState(r.paymentMethod === "CARD_ON_PICKUP" ? "CARD" : "CASH");
  const [preview, setPreview] = useState(null);
  const [costOk, setCostOk] = useState(false);
  const [diffOk, setDiffOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const partial = productAndPack.some((l) => qty[l.id] !== l.quantity);
  const lines = partial ? productAndPack.map((l) => ({ lineId: l.id, quantity: qty[l.id] })) : undefined;
  const linesKey = JSON.stringify(lines || null);

  useEffect(() => {
    let alive = true;
    setPreview(null);
    setErr(null);
    api(`${R_API}/${r.id}/checkout/preview`, { method: "POST", body: lines ? { lines } : {} })
      .then((p) => alive && setPreview(p))
      .catch((x) => alive && setErr(errorText(x, "Nu am putut calcula vânzarea.")));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linesKey, r.id]);

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const out = await api(`${R_API}/${r.id}/checkout`, {
        method: "POST",
        body: { paymentMethod, ...(lines ? { lines } : {}), ...(costOk ? { artfestCostConfirmed: true } : {}), ...(diffOk ? { acceptPriceDifference: true } : {}) },
      });
      onDone(out);
    } catch (x) {
      const d = x.data || {};
      if (d.error === "artfest_cost_unconfirmed") setErr(`${d.message || "Vânzarea are un cost Artfest."} Bifează confirmarea costului.`);
      else if (d.error === "price_difference") setErr(`Totalul POS (${lei(d.posTotalCents)}) diferă de totalul comunicat clientului (${lei(d.expectedTotalCents)}). Verifică și bifează acceptarea.`);
      else setErr(errorText(x, "Vânzarea nu a putut fi înregistrată."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.panel}>
      <div className={styles.head}>
        <h3>Finalizare prin POS – {r.reference}</h3>
        <button type="button" className={styles.btn} onClick={onClose}>
          Închide
        </button>
      </div>
      <p className={styles.notice}>
        Se creează o vânzare POS obișnuită (stocul scade o singură dată; ambalajele se încasează ca produse Artfest). O reîncercare după o eroare nu creează o a doua vânzare.
      </p>
      <table className={styles.lines}>
        <thead>
          <tr>
            <th>Produs</th>
            <th>Rezervat</th>
            <th>Ridicat acum</th>
          </tr>
        </thead>
        <tbody>
          {productAndPack.map((l) => (
            <tr key={l.id}>
              <td>
                {l.title}
                {l.kind === "PACKAGING" ? <span className={styles.muted}> (ambalaj)</span> : null}
              </td>
              <td>{l.quantity}</td>
              <td>
                <input
                  className={styles.input}
                  type="number"
                  min={0}
                  max={l.quantity}
                  value={qty[l.id]}
                  onChange={(e) => setQty((q) => ({ ...q, [l.id]: Math.max(0, Math.min(l.quantity, Number(e.target.value) || 0)) }))}
                  style={{ width: 80 }}
                  aria-label={`Cantitate ridicată ${l.title}`}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {preview ? (
        <>
          <div className={styles.row}>
            <strong>Total POS: {lei(preview.posTotalCents)}</strong>
            {preview.expectedTotalCents !== null ? <span className={styles.muted}>comunicat clientului: {lei(preview.expectedTotalCents)}</span> : <span className={styles.pillWarn}>finalizare parțială</span>}
          </div>
          {preview.problems?.length ? (
            <div className={styles.error}>
              {preview.problems.map((p, i) => (
                <div key={i}>{p.message || p.title || p.reason || JSON.stringify(p)}</div>
              ))}
            </div>
          ) : null}
          {preview.priceDifference ? (
            <label className={styles.check}>
              <input type="checkbox" checked={diffOk} onChange={(e) => setDiffOk(e.target.checked)} /> Am verificat diferența de preț și clientul a fost de acord
            </label>
          ) : null}
          {preview.artfestCost?.requiresConfirmation ? (
            <label className={styles.check}>
              <input type="checkbox" checked={costOk} onChange={(e) => setCostOk(e.target.checked)} /> Confirm costul reducerii suportat de Artfest
            </label>
          ) : null}
        </>
      ) : (
        <p className={styles.muted}>Se calculează…</p>
      )}
      <div className={styles.row}>
        <span>Plata reală:</span>
        <label className={styles.check}>
          <input type="radio" name="pm" checked={paymentMethod === "CASH"} onChange={() => setPaymentMethod("CASH")} /> Numerar
        </label>
        <label className={styles.check}>
          <input type="radio" name="pm" checked={paymentMethod === "CARD"} onChange={() => setPaymentMethod("CARD")} /> Card
        </label>
      </div>
      {err ? <p className={styles.error}>{err}</p> : null}
      <div className={styles.row}>
        <button type="button" className={styles.btnPrimary} disabled={busy || !preview || !productAndPack.some((l) => l.kind === "PRODUCT" && qty[l.id] > 0)} onClick={submit}>
          {busy ? "Se înregistrează…" : `Încasează ${preview ? lei(preview.posTotalCents) : ""}`}
        </button>
      </div>
    </div>
  );
}

/* ===================== modificarea compoziției ===================== */

function EditDialog({ r, onClose, onDone }) {
  const [qty, setQty] = useState(() => Object.fromEntries(r.lines.map((l) => [l.id, l.quantity])));
  const [added, setAdded] = useState({});
  const [options, setOptions] = useState([]);
  const [pickupDate, setPickupDate] = useState(r.pickupDate || "");
  const [wrapNotes, setWrapNotes] = useState(r.wrapNotes || "");
  const [preview, setPreview] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api(`${CATALOG_API}/packaging`)
      .then((d) => setOptions((d.options || []).filter((o) => o.isActive && o.inventory && o.inventory.sellable)))
      .catch(() => setOptions([]));
  }, []);
  const inReservation = new Set(r.lines.filter((l) => l.kind === "PACKAGING").map((l) => l.packagingId));
  const addable = options.filter((o) => !inReservation.has(o.id));
  const body = () => ({ ...updateBody(r.lines, qty, added), pickupDate, wrapNotes });
  // orice schimbare în formular invalidează previzualizarea (salvarea cere o verificare nouă)
  const change = (fn) => {
    setPreview(null);
    fn();
  };
  const check = async () => {
    setBusy(true);
    setErr(null);
    try {
      const b = body();
      setPreview(await api(`${R_API}/${r.id}/update/preview`, { method: "POST", body: { items: b.items, packaging: b.packaging } }));
    } catch (x) {
      setErr(errorText(x, "Nu am putut verifica modificarea."));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      onDone(await api(`${R_API}/${r.id}`, { method: "PATCH", body: body() }));
    } catch (x) {
      if (x.data?.preview) setPreview(x.data.preview);
      setErr(errorText(x, "Nu am putut modifica rezervarea."));
    } finally {
      setBusy(false);
    }
  };
  const problems = preview?.problems || [];
  return (
    <div className={styles.panel}>
      <div className={styles.head}>
        <h3>Modifică rezervarea</h3>
        <button type="button" className={styles.btn} onClick={onClose}>
          Renunță
        </button>
      </div>
      <p className={styles.muted}>
        Cantitățile deja rezervate păstrează prețul și reducerea confirmate clientului (chiar dacă între timp campania s-a încheiat). Produsele, pungile sau accesoriile
        adăugate acum primesc prețul curent. Verifică modificarea înainte de salvare; orice schimbare se comunică clientului.
      </p>
      <table className={styles.lines}>
        <tbody>
          {r.lines.map((l) => (
            <tr key={l.id}>
              <td>{l.title}</td>
              <td>
                <input
                  className={styles.input}
                  type="number"
                  min={0}
                  max={50}
                  value={qty[l.id]}
                  onChange={(e) => change(() => setQty((q) => ({ ...q, [l.id]: Math.max(0, Number(e.target.value) || 0) })))}
                  style={{ width: 80 }}
                  aria-label={`Cantitate ${l.title}`}
                />
              </td>
              <td className={styles.muted}>{l.current ? `liber pentru rezervare: ${l.current.freeForThis}` : ""}</td>
            </tr>
          ))}
          {addable.length ? (
            <tr className={styles.groupRow}>
              <td colSpan={3}>Adaugă pungi / accesorii Artfest (preț curent din inventar)</td>
            </tr>
          ) : null}
          {addable.map((o) => (
            <tr key={o.id}>
              <td>
                {o.name} · {lei(o.inventory.priceCents)}
              </td>
              <td>
                <input
                  className={styles.input}
                  type="number"
                  min={0}
                  max={Math.min(50, o.inventory.publicAvailable)}
                  value={added[o.id] || 0}
                  onChange={(e) => change(() => setAdded((a) => ({ ...a, [o.id]: Math.max(0, Number(e.target.value) || 0) })))}
                  style={{ width: 80 }}
                  aria-label={`Adaugă ${o.name}`}
                />
              </td>
              <td className={styles.muted}>disponibil: {o.inventory.publicAvailable}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className={styles.grid2}>
        <label className={styles.field}>
          Data ridicării
          <input type="date" value={pickupDate} onChange={(e) => setPickupDate(e.target.value)} />
        </label>
        <label className={styles.field}>
          Instrucțiuni ambalare
          <textarea rows={2} value={wrapNotes} onChange={(e) => setWrapNotes(e.target.value)} />
        </label>
      </div>
      {preview ? (
        <div className={styles.notice} role="status" aria-label="Previzualizarea modificării">
          <strong>Previzualizare</strong>
          <table className={styles.lines}>
            <tbody>
              {preview.lines.map((l) => (
                <tr key={`${l.kind}:${l.id}`}>
                  <td>
                    {l.title}
                    <div className={styles.muted}>{updateLineNote(l)}</div>
                  </td>
                  <td>
                    {l.savedQuantity && l.savedQuantity !== l.quantity ? `${l.savedQuantity} → ` : ""}
                    {l.quantity} buc.
                  </td>
                  <td>{UPDATE_STATUS_LABEL[l.status] || l.status}</td>
                  <td>{lei(l.lineTotalCents)}</td>
                </tr>
              ))}
              {preview.removed.map((l) => (
                <tr key={`rm:${l.title}`}>
                  <td>{l.title}</td>
                  <td>{l.quantity} → 0</td>
                  <td>eliminat</td>
                  <td>−{lei(l.lineTotalCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div>
            Total la ridicare: {lei(preview.before.totalCents)} → <strong>{lei(preview.totals.totalCents)}</strong>
            {preview.totals.productsDiscountCents ? ` (reducere ${lei(preview.totals.productsDiscountCents)})` : ""}
          </div>
          {!preview.changed ? <div className={styles.muted}>Compoziția și prețurile rămân neschimbate.</div> : null}
          {preview.blocked.map((b) => (
            <p key={`${b.kind}:${b.id}`} className={styles.error}>
              {blockedText(b)}
            </p>
          ))}
          {problems.map((p) => (
            <p key={`${p.kind}:${p.id}`} className={styles.error}>
              „{p.title || "Produs"}”: cerut {p.requested ?? "—"}, disponibil {p.available ?? 0}.
            </p>
          ))}
        </div>
      ) : null}
      {err ? <p className={styles.error}>{err}</p> : null}
      <div className={styles.row}>
        <button type="button" className={styles.btn} disabled={busy} onClick={check}>
          Verifică modificarea
        </button>
        <button type="button" className={styles.btnPrimary} disabled={busy || !preview || !preview.ok} onClick={save}>
          Salvează modificarea
        </button>
      </div>
    </div>
  );
}

/* ===================== detaliile rezervării ===================== */

function ReservationDialog({ id, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState(null);
  const [setAside, setSetAside] = useState(false);
  const [deadline, setDeadline] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await api(`${R_API}/${id}`);
      setData(d);
      setNotes(d.reservation.adminNotes || "");
      setDeadline(toLocalInput(d.reservation.pickupDeadlineAt));
    } catch (x) {
      setErr(errorText(x, "Nu am putut încărca rezervarea."));
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (path, body = {}) => {
    setBusy(true);
    setErr(null);
    try {
      const d = await api(`${R_API}/${id}/${path}`, { method: "POST", body });
      setData(d);
      setMode(null);
      setReason("");
      onChanged();
    } catch (x) {
      const d = x.data || {};
      if (d.problems?.length) setErr(`${d.message} ${d.problems.map((p) => `„${p.title}”: cerut ${p.requested}, liber ${p.available}`).join("; ")}`);
      else setErr(errorText(x));
    } finally {
      setBusy(false);
    }
  };

  const r = data?.reservation;
  const actions = r ? ACTIONS_BY_STATUS[r.status] || [] : [];
  const wa = r?.customerPhone ? whatsappLink(r.customerPhone, customerMessage(r, r.status === "PENDING" ? "contact" : r.changeNoticePending ? "changed" : r.status === "READY_FOR_PICKUP" ? "ready" : "confirmed")) : null;

  return createPortal(
    <div className={styles.dialogBackdrop} onClick={onClose}>
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="Rezervare" onClick={(e) => e.stopPropagation()}>
        {!r ? (
          <p className={err ? styles.error : styles.muted}>{err || "Se încarcă…"}</p>
        ) : (
          <>
            <div className={styles.dialogHead}>
              <div>
                <h3>
                  Rezervare {r.reference} <StatusPills r={r} />
                </h3>
                <p className={styles.muted}>
                  Trimisă {dateTimeRo(r.createdAt)} · revizia {r.revision}
                </p>
              </div>
              <div className={`${styles.row} ${styles.noPrint}`}>
                <button type="button" className={styles.btn} onClick={() => window.print()}>
                  Tipărește
                </button>
                <button type="button" className={styles.btn} onClick={onClose}>
                  Închide
                </button>
              </div>
            </div>

            <div className={styles.grid2}>
              <div>
                <strong>{r.customerName || "(anonimizat)"}</strong>
                <div>{r.customerPhoneDisplay || "—"}</div>
                {r.customerPhone ? (
                  <div className={`${styles.row} ${styles.noPrint}`}>
                    <a className={styles.btn} href={`tel:${r.customerPhone}`}>
                      Sună
                    </a>
                    {wa ? (
                      <a className={styles.btn} href={wa} target="_blank" rel="noopener noreferrer">
                        WhatsApp
                      </a>
                    ) : null}
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(r.customerPhoneDisplay || r.customerPhone);
                          setCopied(true);
                        } catch {
                          setCopied(false);
                        }
                      }}
                    >
                      {copied ? "Copiat" : "Copiază telefonul"}
                    </button>
                  </div>
                ) : null}
              </div>
              <div>
                <div>
                  Ridicare: <strong>{dateRo(r.pickupDate)}</strong> {r.pickupSlot ? `(${r.pickupSlot})` : ""}
                </div>
                <div>Termen: {r.pickupDeadlineAt ? dateTimeRo(r.pickupDeadlineAt) : "—"}</div>
                {r.holdsStock ? (
                  <div>
                    Stoc ținut până la: <strong>{dateTimeRo(r.holdUntil)}</strong>
                    {r.status === "PENDING" ? " (solicitare: max. 12 h fără confirmare)" : ""}
                  </div>
                ) : r.holdLapsed ? (
                  <div className={styles.warning}>
                    {r.status === "PENDING"
                      ? "Solicitarea are peste 12 h fără confirmare: nu mai ține stocul. La confirmare se reverifică disponibilitatea."
                      : "Termenul de ridicare a trecut: rezervarea nu mai ține stocul. Prelungește termenul (se reverifică disponibilitatea) sau anuleaz-o."}
                  </div>
                ) : null}
                <div>Plată preferată: {PAYMENT_METHOD_LABEL[r.paymentMethod]}</div>
                {r.sale ? (
                  <div>
                    Vânzare POS: {r.sale.receiptReference || r.sale.id} · {lei(r.sale.totalPaidCents)} · {r.sale.paymentMethod}
                    {r.completedPartially ? " · parțială" : ""}
                  </div>
                ) : null}
              </div>
            </div>

            {r.conflict && r.conflictShort?.length ? (
              <p className={styles.error}>
                Conflict de stoc (rezervarea nu a fost anulată automat):{" "}
                {r.conflictShort
                  .map((c) => `„${(r.lines || []).find((l) => l.inventoryItemId === c.inventoryItemId)?.title || "produs"}”: rezervat ${c.quantity}, disponibil ${c.available}`)
                  .join("; ")}
                . Modifică rezervarea și anunță clientul, sau anuleaz-o.
              </p>
            ) : null}
            {r.customerNotes ? <p className={styles.notice}>Observații client: {r.customerNotes}</p> : null}
            {r.wrapNotes ? <p className={styles.notice}>Ambalare: {r.wrapNotes}</p> : null}
            {r.closedReason ? <p className={styles.warning}>Motiv: {r.closedReason}</p> : null}

            <table className={styles.lines}>
              <thead>
                <tr>
                  <th>Produs</th>
                  <th>Cant.</th>
                  <th className={styles.right}>Preț</th>
                  <th className={styles.right}>Total</th>
                  <th className={styles.noPrint}>Acum</th>
                </tr>
              </thead>
              <tbody>
                {groupedLines(r.lines).map((l) =>
                  l.group ? (
                    <tr key={l.group} className={styles.groupRow}>
                      <td colSpan={5}>{l.group}</td>
                    </tr>
                  ) : (
                  <tr key={l.id}>
                    <td>
                      {l.title}
                      <div className={styles.muted}>
                        {l.kind === "PACKAGING" ? "accesoriu Artfest (încasare Artfest)" : l.creator || ""}
                        {l.current?.barcode ? ` · ${l.current.barcode}` : ""}
                        {l.current?.includes?.length ? ` · include ${l.current.includes.join(", ")}` : ""}
                      </div>
                    </td>
                    <td>
                      {l.quantity}
                      {r.status === "COMPLETED" ? <div className={styles.muted}>ridicat {l.completedQty}</div> : null}
                    </td>
                    <td className={styles.right}>{lei(l.unitListCents)}</td>
                    <td className={styles.right}>
                      {lei(l.lineTotalCents)}
                      {l.lineDiscountCents ? <div className={styles.muted}>−{lei(l.lineDiscountCents)}</div> : null}
                    </td>
                    <td className={styles.noPrint}>
                      {l.current ? (
                        l.current.sellable && l.current.freeForThis >= l.quantity ? (
                          <span className={styles.pillOn}>liber {l.current.freeForThis}</span>
                        ) : (
                          <span className={styles.pillWarn}>{l.current.sellable ? `liber doar ${l.current.freeForThis}` : "indisponibil"}</span>
                        )
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                  )
                )}
              </tbody>
            </table>
            <Totals totals={r.totals} />

            {err ? <p className={styles.error}>{err}</p> : null}

            {r.changeNoticePending ? (
              <div className={`${styles.warning} ${styles.noPrint}`}>
                Rezervarea a fost modificată. Comunică clientului noile detalii (telefon / WhatsApp), apoi marchează.
                <div className={styles.row}>
                  <button type="button" className={styles.btn} disabled={busy} onClick={() => act("notified")}>
                    Clientul a fost anunțat și este de acord
                  </button>
                </div>
              </div>
            ) : null}

            <div className={styles.noPrint}>
              {mode === "edit" ? (
                <EditDialog
                  r={r}
                  onClose={() => setMode(null)}
                  onDone={(d) => {
                    setData(d);
                    setMode(null);
                    onChanged();
                  }}
                />
              ) : mode === "checkout" ? (
                <CheckoutDialog
                  r={r}
                  onClose={() => setMode(null)}
                  onDone={(d) => {
                    setData(d);
                    setMode(null);
                    onChanged();
                  }}
                />
              ) : (
                <div className={styles.list}>
                  {actions.includes("confirm") ? (
                    <div className={styles.panel}>
                      <strong>Confirmare</strong>
                      <p className={styles.warning}>POS-ul nu protejează automat produsele rezervate. Pune-le fizic deoparte înainte de a confirma.</p>
                      <label className={styles.check}>
                        <input type="checkbox" checked={setAside} onChange={(e) => setSetAside(e.target.checked)} /> Am pus fizic deoparte produsele (și ambalajele)
                      </label>
                      <label className={styles.field}>
                        Termen de ridicare (gol = implicit)
                        <input type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
                      </label>
                      <div className={styles.row}>
                        <button type="button" className={styles.btnPrimary} disabled={busy || !setAside} onClick={() => act("confirm", { setAsideConfirmed: true, ...(deadline ? { pickupDeadlineAt: fromLocalInput(deadline) } : {}) })}>
                          Confirmă rezervarea
                        </button>
                      </div>
                    </div>
                  ) : null}
                  <div className={styles.row}>
                    {actions.includes("ready") ? (
                      <button type="button" className={styles.btnPrimary} disabled={busy} onClick={() => act("ready")}>
                        Marchează pregătită
                      </button>
                    ) : null}
                    {actions.includes("checkout") ? (
                      <button type="button" className={styles.btnPrimary} disabled={busy} onClick={() => setMode("checkout")}>
                        Finalizează (POS)
                      </button>
                    ) : null}
                    {actions.includes("edit") ? (
                      <button type="button" className={styles.btn} disabled={busy} onClick={() => setMode("edit")}>
                        Modifică
                      </button>
                    ) : null}
                    {actions.includes("checkout") ? (
                      <a className={styles.btn} href="/admin?tab=artfestFair&section=pos" target="_blank" rel="noopener noreferrer">
                        Deschide POS
                      </a>
                    ) : null}
                    {!r.saleId && ["CONFIRMED", "READY_FOR_PICKUP"].includes(r.status) ? (
                      <button type="button" className={styles.btn} disabled={busy} onClick={() => act("reconcile")} title="Dacă vânzarea POS s-a înregistrat, dar rezervarea nu a fost actualizată">
                        Reconciliază
                      </button>
                    ) : null}
                  </div>
                  {actions.includes("deadline") ? (
                    <div className={styles.row}>
                      <input className={styles.input} type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} aria-label="Termen nou" />
                      <button type="button" className={styles.btn} disabled={busy || !deadline} onClick={() => act("deadline", { pickupDeadlineAt: fromLocalInput(deadline) })}>
                        Schimbă termenul
                      </button>
                    </div>
                  ) : null}
                  {r.status === "EXPIRED" && r.confirmedAt && !r.saleId ? (
                    <div className={styles.row}>
                      <input className={styles.input} type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} aria-label="Termen nou" />
                      <button type="button" className={styles.btn} disabled={busy || !deadline} onClick={() => act("deadline", { pickupDeadlineAt: fromLocalInput(deadline) })}>
                        Reactivează cu termen nou
                      </button>
                      <span>Doar dacă produsele sunt încă disponibile (se verifică acum).</span>
                    </div>
                  ) : null}
                  {actions.includes("reject") || actions.includes("cancel") ? (
                    <div className={styles.row}>
                      <input className={styles.input} placeholder="Motiv (comunicat clientului)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} style={{ flex: 1 }} />
                      {actions.includes("reject") ? (
                        <button type="button" className={styles.btnDanger} disabled={busy || reason.trim().length < 3} onClick={() => act("reject", { reason })}>
                          Respinge
                        </button>
                      ) : null}
                      {actions.includes("cancel") ? (
                        <button type="button" className={styles.btnDanger} disabled={busy || reason.trim().length < 3} onClick={() => window.confirm("Anulezi rezervarea?") && act("cancel", { reason })}>
                          Anulează
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  <label className={styles.field}>
                    Note interne (nu se trimit clientului)
                    <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={() => notes !== (r.adminNotes || "") && act("notes", { adminNotes: notes })} />
                  </label>
                </div>
              )}
            </div>

            <div className={`${styles.events} ${styles.noPrint}`}>
              {(r.events || []).map((e) => (
                <div key={e.id}>
                  {dateTimeRo(e.createdAt)} · {resEventText(e)}
                  {e.toStatus && e.fromStatus ? ` (${RES_STATUS_LABEL[e.fromStatus]} → ${RES_STATUS_LABEL[e.toStatus]})` : ""}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body
  );
}

/* ===================== lista ===================== */

/** Marginea implicită a <body> (8px, din CSS global) dă scroll orizontal în Admin; anulată DOAR cât timp e deschisă această secțiune. */
function useNoBodyMargin() {
  useEffect(() => {
    const prev = document.body.style.margin;
    document.body.style.margin = "0";
    return () => {
      document.body.style.margin = prev;
    };
  }, []);
}

export default function AdminFairReservationsPanel() {
  useNoBodyMargin();
  const [searchParams, setSearchParams] = useSearchParams();
  const [filter, setFilter] = useState("all");
  const [q, setQ] = useState("");
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const openId = searchParams.get("reservation");

  const load = useCallback(async () => {
    setErr(null);
    try {
      setData(await api(`${R_API}?filter=${filter}&q=${encodeURIComponent(q)}`));
    } catch (x) {
      setErr(errorText(x, "Nu am putut încărca rezervările."));
    }
  }, [filter, q]);
  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [load]);

  const open = (id) => {
    const next = new URLSearchParams(searchParams);
    if (id) next.set("reservation", id);
    else next.delete("reservation");
    setSearchParams(next, { replace: !id });
  };

  const st = data?.stats;
  return (
    <div className={styles.wrap}>
      <section className={styles.panel}>
        <div className={styles.head}>
          <div>
            <h3>Rezervări online</h3>
            <p className={styles.muted}>Solicitările nu blochează stocul și nu sunt vânzări. Vânzările apar doar după finalizarea prin POS.</p>
          </div>
          <button type="button" className={styles.btn} onClick={load}>
            Reîmprospătează
          </button>
        </div>
        {st ? (
          <ul className={styles.stats}>
            <li>
              <strong>{st.requests}</strong> solicitări
            </li>
            <li>
              <strong>{st.confirmed}</strong> confirmate
            </li>
            <li>
              <strong>{st.completed}</strong> finalizate
            </li>
            <li>
              <strong>{st.canceledOrExpired}</strong> anulate / respinse / expirate
            </li>
            <li>
              <strong>{lei(st.openValueCents)}</strong> valoare rezervări deschise
            </li>
            <li>
              <strong>{lei(st.salesFromReservationsCents)}</strong> vânzări din rezervări
            </li>
            <li>
              <strong>{lei(st.packagingSoldCents)}</strong> ambalaje vândute
            </li>
          </ul>
        ) : null}
        <p className={styles.notice}>
          Cantitățile rezervate (solicitări: max. 12 h; confirmate: până la termenul de ridicare) sunt protejate în POS: casa nu le vinde altui client
          decât după eliberarea explicită a rezervării. Puneți totuși produsele confirmate fizic deoparte.
        </p>
        {data?.maintenance?.conflicts?.length ? (
          <div className={styles.error}>
            Conflicte de stoc (vânzări POS / modificări după confirmare):{" "}
            {data.maintenance.conflicts.map((c) => (
              <button key={c.id} type="button" className={styles.btn} onClick={() => open(c.id)}>
                {c.reference}
              </button>
            ))}
          </div>
        ) : null}
        <div className={styles.tabs}>
          {RES_FILTERS.map((f) => (
            <button key={f.id} type="button" className={filter === f.id ? styles.tabActive : styles.tab} onClick={() => setFilter(f.id)}>
              {f.label}
              {f.count && data?.counts?.[f.count] ? ` (${data.counts[f.count]})` : ""}
            </button>
          ))}
        </div>
        <input className={styles.input} placeholder="Caută după referință, nume sau telefon" value={q} onChange={(e) => setQ(e.target.value)} />
        {err ? <p className={styles.error}>{err}</p> : null}
        {!data ? (
          <p className={styles.muted}>Se încarcă…</p>
        ) : !data.reservations.length ? (
          <p className={styles.muted}>Nicio rezervare.</p>
        ) : (
          <div className={styles.list}>
            {data.reservations.map((r) => (
              <button key={r.id} type="button" className={`${styles.resCard} ${r.conflict ? styles.resCardConflict : ""}`} onClick={() => open(r.id)}>
                <div className={styles.resTop}>
                  <span className={styles.resRef}>{r.reference}</span>
                  <StatusPills r={r} />
                </div>
                <div>
                  {r.customerName || "(anonimizat)"} · {r.customerPhoneDisplay || "—"}
                </div>
                <div className={styles.muted}>
                  {r.lines.filter((l) => l.kind === "PRODUCT").reduce((s, l) => s + l.quantity, 0)} produse · {lei(r.totals.totalCents)} · ridicare {dateRo(r.pickupDate)}
                  {r.pickupDeadlineAt ? ` · termen ${dateTimeRo(r.pickupDeadlineAt)}` : ""} · {PAYMENT_METHOD_LABEL[r.paymentMethod]}
                </div>
              </button>
            ))}
          </div>
        )}
      </section>
      {openId ? <ReservationDialog id={openId} onClose={() => open(null)} onChanged={load} /> : null}
    </div>
  );
}
