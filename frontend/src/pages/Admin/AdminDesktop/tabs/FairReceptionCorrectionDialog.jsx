// src/pages/Admin/AdminDesktop/tabs/FairReceptionCorrectionDialog.jsx
//
// Admin → Târg → Recepție: „Corectează recepția”. Cantitățile, limita corectabilă și istoricul vin de la
// server (GET /inventory/:id/corrections); serverul reverifică totul la salvare, sub același lock ca
// vânzarea din POS. Fereastra rămâne deschisă după salvare, cu istoricul actualizat.

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../../../lib/api";
import styles from "./AdminFairReception.module.css";
import { correctionPayload, correctionPreview, onlineRestockQty, uncoveredReservations } from "./adminFairReception.js";

const API = "/api/admin/artfest-fair/inventory";

function newKey() {
  try {
    return crypto.randomUUID();
  } catch {
    return `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

function formatDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("ro-RO", { timeZone: "Europe/Bucharest" });
}

const errorText = (err, fallback) => err?.data?.message || err?.message || fallback;

function UndoForm({ busy, onSubmit, onCancel }) {
  const [note, setNote] = useState("");
  return (
    <form
      className={styles.subForm}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(note);
      }}
    >
      <label className={styles.field}>
        <span>Motivul anulării corecției (obligatoriu)</span>
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} autoFocus />
      </label>
      <div className={styles.formActions}>
        <button type="button" className={styles.ghostBtn} onClick={onCancel} disabled={busy}>
          Renunță
        </button>
        <button type="submit" className={styles.dangerBtn} disabled={busy || note.trim().length < 3}>
          {busy ? "Se anulează…" : "Anulează corecția"}
        </button>
      </div>
    </form>
  );
}

function CorrectionHistory({ corrections, busy, undoId, setUndoId, onUndo }) {
  if (!corrections.length) return <p className={styles.muted}>Nu există corecții pentru acest produs.</p>;
  return (
    <ul className={styles.correctionList}>
      {corrections.map((c) => (
        <li key={c.id}>
          <div className={styles.titleRow}>
            <strong>
              {c.reasonLabel}: {c.quantity} buc.
            </strong>
            {c.undone && <span className={styles.badge}>Anulată</span>}
          </div>
          <p className={styles.muted}>
            {formatDate(c.createdAt)} · {c.actorName || "Administrator"}
          </p>
          <p className={styles.muted}>
            Recepționat {c.before.receivedQty} → {c.after.receivedQty} · Deteriorat {c.before.damagedQty} → {c.after.damagedQty} · Disponibil{" "}
            {c.before.availableQty} → {c.after.availableQty}
          </p>
          {c.note && <p className={styles.muted}>Observații: {c.note}</p>}
          {c.onlineRestock && (
            <p className={styles.muted}>
              Readăugate în stocul online: {c.onlineRestock.qty} buc.
              {c.onlineRestock.after.readyQty !== null ? ` (stoc online ${c.onlineRestock.before.readyQty ?? "—"} → ${c.onlineRestock.after.readyQty})` : ""}
            </p>
          )}
          {c.reservationsUncoveredQty > 0 && (
            <p className={styles.muted}>Confirmat: {c.reservationsUncoveredQty} buc. rezervate online rămase fără stoc.</p>
          )}
          {c.undone && (
            <p className={styles.muted}>
              Anulată la {formatDate(c.undone.at)} de {c.undone.actorName || "Administrator"}: {c.undone.note}. Disponibil {c.undone.before.availableQty} →{" "}
              {c.undone.after.availableQty}
              {c.undone.onlineWithdrawal ? `. Retrase din stocul online: ${c.undone.onlineWithdrawal.qty} buc.` : ""}
            </p>
          )}
          {!c.undone && c.canUndo && undoId !== c.id && (
            <button type="button" className={styles.ghostBtn} onClick={() => setUndoId(c.id)} disabled={busy}>
              Anulează corecția
            </button>
          )}
          {!c.undone && !c.canUndo && (
            <p className={styles.muted}>Nu se mai poate anula: produsul este închis sau bucățile deteriorate sunt într-un retur.</p>
          )}
          {undoId === c.id && c.onlineRestock && (
            <p className={styles.diffWarning}>
              Anularea retrage {c.onlineRestock.qty} buc. din stocul online. Dacă s-au vândut între timp, anularea este refuzată.
            </p>
          )}
          {undoId === c.id && <UndoForm busy={busy} onSubmit={(note) => onUndo(c.id, note)} onCancel={() => setUndoId(null)} />}
        </li>
      ))}
    </ul>
  );
}

export default function FairReceptionCorrectionDialog({ lineId, onSaved, onClose }) {
  const [data, setData] = useState(null);
  const [quantity, setQuantity] = useState("1");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [restockOnline, setRestockOnline] = useState(false);
  const [confirmReservations, setConfirmReservations] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [undoId, setUndoId] = useState(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  // aceeași cheie la retrimitere (dublu click, rețea); o cheie nouă după fiecare operație reușită
  const keyRef = useRef(newKey());

  const load = useCallback(async () => {
    try {
      setData(await api(`${API}/${encodeURIComponent(lineId)}/corrections`));
    } catch (err) {
      setError(errorText(err, "Nu am putut încărca produsul."));
    }
  }, [lineId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape" && !busyRef.current) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function send(path, body, message) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    setFieldErrors({});
    try {
      const res = await api(`${API}/${encodeURIComponent(lineId)}/corrections${path}`, {
        method: "POST",
        headers: { "Idempotency-Key": keyRef.current },
        body,
      });
      keyRef.current = newKey();
      setData(res);
      setQuantity("1");
      setReason("");
      setNote("");
      setRestockOnline(false);
      setUndoId(null);
      setNotice(res.replayed ? "Operațiunea era deja înregistrată." : message);
      onSaved(res.item, message);
    } catch (err) {
      setError(errorText(err, "Operațiunea nu a reușit."));
      setFieldErrors(err?.data?.fields || {});
      // vânzare / corecție făcută între timp: cantitățile reale
      if (err?.status === 409 || err?.data?.error) await load();
    } finally {
      // confirmarea e valabilă doar pentru cantitățile văzute atunci
      setConfirmReservations(false);
      busyRef.current = false;
      setBusy(false);
    }
  }

  function onSubmit(event) {
    event.preventDefault();
    const { body, fields } = correctionPayload({ quantity, reason, note, restockOnline, confirmReservations }, data);
    if (fields) {
      setFieldErrors(fields);
      return;
    }
    send("", body, reason === "NOT_SENT" ? "Corecție salvată: produse netrimise." : "Corecție salvată: produse deteriorate.");
  }

  const item = data?.item;
  const preview = data ? correctionPreview({ quantity, reason }, data) : null;
  const restockQty = data ? onlineRestockQty({ quantity, reason }, data) : 0;
  const uncovered = data ? uncoveredReservations({ quantity, reason }, data) : 0;

  const body = (
    <div
      className={styles.cameraBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={item ? `Corectează recepția: ${item.title}` : "Corectează recepția"}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busyRef.current) onClose();
      }}
    >
      <div className={styles.receiveBox}>
        <div className={styles.cameraHead}>
          <strong>Corectează recepția</strong>
          <button type="button" className={styles.ghostBtn} onClick={onClose} disabled={busy}>
            Închide
          </button>
        </div>

        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className={styles.errorText} role="alert">
            {error}
          </p>
        )}
        {!data && !error && <p className={styles.muted}>Se încarcă…</p>}

        {item && (
          <>
            <div>
              <strong>{item.title}</strong>
              {item.variantLabel && <div className={styles.muted}>{item.variantLabel}</div>}
              <div className={styles.muted}>
                {item.vendor?.name || "—"} · <span className={styles.code}>{item.barcodeDisplay}</span>
              </div>
            </div>
            <dl className={styles.facts}>
              <div><dt>Declarat</dt><dd>{item.declaredQty}</dd></div>
              <div><dt>Recepționat</dt><dd>{item.receivedQty}</dd></div>
              <div><dt>Vândut</dt><dd>{item.soldQty}</dd></div>
              <div><dt>Disponibil</dt><dd>{item.availableQty}</dd></div>
              {item.notSentQty > 0 && <div><dt>Netrimis</dt><dd>{item.notSentQty}</dd></div>}
              {item.damagedQty > 0 && <div><dt>Deteriorat</dt><dd>{item.damagedQty}</dd></div>}
              {item.returnedQty > 0 && <div><dt>Returnat</dt><dd>{item.returnedQty}</dd></div>}
            </dl>
            {data.heldInReturnsQty > 0 && (
              <p className={styles.diffWarning}>
                {data.heldInReturnsQty} buc. sunt într-un retur în pregătire și nu se pot corecta. Modifică întâi returul.
              </p>
            )}
            {data.reservedOnlineQty > 0 && (
              <p className={styles.diffWarning}>
                {data.reservedOnlineQty} buc. sunt rezervate online de clienți.
              </p>
            )}

            {data.correctableQty > 0 ? (
              <form className={styles.form} onSubmit={onSubmit} noValidate>
                <div className={styles.field}>
                  <label htmlFor="fair-correction-qty">Cantitate de corectat (maximum {data.correctableQty})</label>
                  <input
                    id="fair-correction-qty"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={data.correctableQty}
                    step={1}
                    value={quantity}
                    onChange={(e) => {
                      setQuantity(e.target.value);
                      setConfirmReservations(false);
                    }}
                  />
                  {fieldErrors.quantity && <span className={styles.fieldError}>{fieldErrors.quantity}</span>}
                  {data.correctableQty > 1 && (
                    <button type="button" className={styles.ghostBtn} onClick={() => {
                        setQuantity(String(data.correctableQty));
                        setConfirmReservations(false);
                      }} disabled={busy}>
                      Toată cantitatea disponibilă
                    </button>
                  )}
                </div>
                <label className={styles.field}>
                  <span>Motiv (obligatoriu, vizibil vânzătorului)</span>
                  <select className={styles.correctionSelect} value={reason} onChange={(e) => {
                      setReason(e.target.value);
                      setRestockOnline(false);
                      setConfirmReservations(false);
                    }}>
                    <option value="">Alege motivul</option>
                    {data.reasons.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                  {fieldErrors.reason && <span className={styles.fieldError}>{fieldErrors.reason}</span>}
                </label>
                {reason === "NOT_SENT" && (
                  <div className={styles.restockOption}>
                    <label className={styles.checkboxRow}>
                      <input
                        type="checkbox"
                        checked={restockOnline && restockQty > 0}
                        disabled={restockQty === 0}
                        onChange={(e) => setRestockOnline(e.target.checked)}
                      />
                      <span>Readaugă cantitatea în stocul online al magazinului</span>
                    </label>
                    <span className={styles.muted}>
                      {!data.onlineRestock.available
                        ? data.onlineRestock.message
                        : restockQty === 0
                          ? preview
                            ? "Bucățile corectate nu au fost scăzute din stocul online."
                            : "Introdu o cantitate validă."
                          : `Revin online ${restockQty} buc.${
                              data.onlineRestock.currentQty !== null ? ` (stoc online acum: ${data.onlineRestock.currentQty})` : ""
                            }. Verifică întâi că vânzătorul nu și-a mărit deja stocul.`}
                    </span>
                    {fieldErrors.restockOnline && <span className={styles.fieldError}>{fieldErrors.restockOnline}</span>}
                  </div>
                )}
                <label className={styles.field}>
                  <span>Observații (opțional, doar pentru administratori)</span>
                  <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
                  {fieldErrors.note && <span className={styles.fieldError}>{fieldErrors.note}</span>}
                </label>
                {preview && (
                  <p className={styles.muted} role="status">
                    După corecție: recepționat {preview.receivedQty}, deteriorat {preview.damagedQty}, disponibil {preview.availableQty}.
                  </p>
                )}
                {uncovered > 0 && (
                  <div className={styles.reservationAlert} role="alert">
                    <strong>
                      Atenție: {uncovered} buc. rezervate online rămân fără stoc.
                    </strong>
                    <ul>
                      {data.reservations.map((r) => (
                        <li key={r.id}>
                          {r.reference}: {r.quantity} buc.
                        </li>
                      ))}
                    </ul>
                    <p>Rezervările și plățile nu se modifică, iar clienții nu sunt anunțați automat. Contactează-i separat.</p>
                    <label className={styles.checkboxRow}>
                      <input type="checkbox" checked={confirmReservations} onChange={(e) => setConfirmReservations(e.target.checked)} />
                      <span>Am înțeles și vreau să salvez corecția</span>
                    </label>
                    {fieldErrors.reservations && <span className={styles.fieldError}>{fieldErrors.reservations}</span>}
                  </div>
                )}
                <div className={styles.formActions}>
                  <button type="submit" className={styles.primaryBtn} disabled={busy || (uncovered > 0 && !confirmReservations)}>
                    {busy ? "Se salvează…" : "Salvează corecția"}
                  </button>
                </div>
              </form>
            ) : (
              <p className={styles.muted}>Nu există bucăți disponibile de corectat. Cele vândute sau returnate nu se pot modifica.</p>
            )}

            <div className={styles.history}>
              <strong>Istoricul corecțiilor</strong>
              <CorrectionHistory
                corrections={data.corrections}
                busy={busy}
                undoId={undoId}
                setUndoId={setUndoId}
                onUndo={(correctionId, undoNote) =>
                  send(`/${encodeURIComponent(correctionId)}/undo`, { note: undoNote }, "Corecția a fost anulată; stocul a revenit.")
                }
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
  return typeof document === "undefined" ? body : createPortal(body, document.body);
}
