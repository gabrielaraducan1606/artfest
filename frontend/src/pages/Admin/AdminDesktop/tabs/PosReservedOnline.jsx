// src/pages/Admin/AdminDesktop/tabs/PosReservedOnline.jsx
//
// POS: bucăți rezervate online din catalogul /cadou. Casierul vede câte bucăți sunt rezervate și de cine
// (referința rezervării), poate deschide rezervarea și, DOAR explicit (motiv + confirmare), poate elibera
// produsul din rezervare pentru a-l vinde altui client. Eliberarea scrie în istoricul rezervării; dacă nu
// mai rămâne niciun cadou, rezervarea se anulează (nu rămâne „aparent validă”). Fără scrieri în inventar.

import { useState } from "react";
import { api } from "../../../../lib/api";
import shared from "../AdminDesktop.module.css";
import styles from "./AdminFairPos.module.css";
import cancelStyles from "./AdminArtfestFairTab.module.css";
import { Modal } from "./AdminFairCancellation.jsx";
import { CATALOG_API } from "./adminFairCatalog.js";
import { reservationAdminLink } from "./posReservedOnline.js";

const STATUS_LABEL = {
  PENDING: "solicitare neconfirmată",
  CONFIRMED: "confirmată",
  READY_FOR_PICKUP: "pregătită de ridicare",
};

function formatUntil(value) {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("ro-RO", { timeZone: "Europe/Bucharest", dateStyle: "short", timeStyle: "short" });
}

export function PosReservedOnline({ entries, onReleased, onDismiss, busy = false }) {
  const [releasing, setReleasing] = useState(null);
  if (!entries?.length) return null;
  return (
    <div className={styles.reservedBox} role="status">
      {entries.map((e) => (
        <div key={e.inventoryItemId} className={styles.reservedEntry}>
          <div className={styles.reservedHead}>
            <strong>
              {e.title}: rezervat online {e.reservedQty} {e.reservedQty === 1 ? "bucată" : "bucăți"}
            </strong>
            {e.freeQty !== null && <span className={shared.subtle}> · libere pentru vânzare: {e.freeQty}</span>}
            {onDismiss && (
              <button type="button" className={styles.linkBtn} onClick={() => onDismiss(e.inventoryItemId)} aria-label={`Ascunde ${e.title}`}>
                Ascunde
              </button>
            )}
          </div>
          <ul className={styles.reservedList}>
            {e.reservations.map((r) => (
              <li key={r.id}>
                <span>
                  <strong>{r.reference}</strong> · {r.quantity} buc. · {STATUS_LABEL[r.status] || r.status}
                  {r.holdUntil ? ` · ținută până la ${formatUntil(r.holdUntil)}` : ""}
                </span>
                <a className={styles.linkBtn} href={reservationAdminLink(r.id)} target="_blank" rel="noreferrer">
                  Deschide rezervarea
                </a>
                <button type="button" className={styles.ghostBtn} onClick={() => setReleasing({ entry: e, reservation: r })} disabled={busy}>
                  Eliberează pentru vânzare…
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {releasing && (
        <ReleaseDialog
          entry={releasing.entry}
          reservation={releasing.reservation}
          onClose={() => setReleasing(null)}
          onDone={(result) => {
            setReleasing(null);
            onReleased?.(releasing.entry, releasing.reservation, result);
          }}
        />
      )}
    </div>
  );
}

function ReleaseDialog({ entry, reservation, onClose, onDone }) {
  const [reason, setReason] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ok = reason.trim().length >= 3 && understood;

  async function confirm() {
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      const res = await api(`${CATALOG_API}/reservations/${encodeURIComponent(reservation.id)}/release`, {
        method: "POST",
        body: { inventoryItemId: entry.inventoryItemId, reason: reason.trim() },
      });
      onDone(res);
    } catch (err) {
      setError(err?.data?.message || err?.message || "Eliberarea nu a reușit.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Eliberează din rezervarea ${reservation.reference}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className={cancelStyles.ghostBtn} onClick={onClose} disabled={busy}>
            Renunță
          </button>
          <button type="button" className={cancelStyles.dangerBtn} onClick={confirm} disabled={busy || !ok}>
            {busy ? "Se eliberează…" : "Eliberează produsul"}
          </button>
        </>
      }
    >
      <p>
        „{entry.title}” ({reservation.quantity} buc.) va fi <strong>scos din rezervarea {reservation.reference}</strong>, ca să poată fi vândut
        altui client.
      </p>
      <ul className={shared.subtle}>
        <li>Dacă rezervarea nu mai conține alte cadouri, ea se anulează.</li>
        <li>Altfel, rezervarea rămâne cu celelalte produse, marcată „de comunicat clientului”: nu se poate finaliza până nu anunți clientul.</li>
        <li>Eliberarea și motivul apar în istoricul rezervării. Stocul nu se modifică; scade doar la încasare.</li>
      </ul>
      <label className={cancelStyles.field}>
        <span>Motivul eliberării (obligatoriu)</span>
        <textarea rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <label className={styles.checkLine}>
        <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
        <span>Am înțeles: clientul rezervării {reservation.reference} trebuie anunțat.</span>
      </label>
      {error && <div className={shared.error}>{error}</div>}
    </Modal>
  );
}
