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
  toLocalInput,
  whatsappLink,
} from "./adminFairCatalog.js";

const R_API = `${CATALOG_API}/reservations`;

function Totals({ totals }) {
  return (
    <div className={styles.totalsBox}>
      <div>
        <span>Produse</span>
        <span>{lei(totals.productsListCents)}</span>
      </div>
      {totals.productsDiscountCents ? (
        <div>
          <span>Reduceri</span>
          <span>−{lei(totals.productsDiscountCents)}</span>
        </div>
      ) : null}
      <div>
        <span>Pungi</span>
        <span>{lei(totals.bagsCents)}</span>
      </div>
      <div>
        <span>Ambalare</span>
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
  const [pickupDate, setPickupDate] = useState(r.pickupDate || "");
  const [wrapNotes, setWrapNotes] = useState(r.wrapNotes || "");
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const items = r.lines.filter((l) => l.kind === "PRODUCT" && l.inventoryItemId && qty[l.id] > 0).map((l) => ({ id: l.inventoryItemId, quantity: qty[l.id] }));
      const packaging = r.lines.filter((l) => l.kind === "PACKAGING" && l.packagingId && qty[l.id] > 0).map((l) => ({ id: l.packagingId, quantity: qty[l.id] }));
      onDone(await api(`${R_API}/${r.id}`, { method: "PATCH", body: { items, packaging, pickupDate, wrapNotes } }));
    } catch (x) {
      setErr(errorText(x, "Nu am putut modifica rezervarea."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.panel}>
      <div className={styles.head}>
        <h3>Modifică rezervarea</h3>
        <button type="button" className={styles.btn} onClick={onClose}>
          Renunță
        </button>
      </div>
      <p className={styles.muted}>Prețurile se recalculează la valorile curente. Orice modificare trebuie comunicată clientului înainte de confirmare / predare.</p>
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
                  onChange={(e) => setQty((q) => ({ ...q, [l.id]: Math.max(0, Number(e.target.value) || 0) }))}
                  style={{ width: 80 }}
                  aria-label={`Cantitate ${l.title}`}
                />
              </td>
              <td className={styles.muted}>{l.current ? `liber pentru rezervare: ${l.current.freeForThis}` : ""}</td>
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
      {err ? <p className={styles.error}>{err}</p> : null}
      <button type="button" className={styles.btnPrimary} disabled={busy} onClick={save}>
        Salvează modificarea
      </button>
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
                <div>Plată preferată: {PAYMENT_METHOD_LABEL[r.paymentMethod]}</div>
                {r.sale ? (
                  <div>
                    Vânzare POS: {r.sale.receiptReference || r.sale.id} · {lei(r.sale.totalPaidCents)} · {r.sale.paymentMethod}
                    {r.completedPartially ? " · parțială" : ""}
                  </div>
                ) : null}
              </div>
            </div>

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
                {r.lines.map((l) => (
                  <tr key={l.id}>
                    <td>
                      {l.title}
                      <div className={styles.muted}>
                        {l.kind === "PACKAGING" ? "ambalaj Artfest" : l.creator || ""}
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
                ))}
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
                  {dateTimeRo(e.createdAt)} · {e.type}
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
        <p className={styles.warning}>POS-ul nu protejează automat cantitățile rezervate: după confirmare, produsele trebuie puse fizic deoparte.</p>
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
