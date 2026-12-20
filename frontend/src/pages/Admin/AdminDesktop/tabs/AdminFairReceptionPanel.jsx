// src/pages/Admin/AdminDesktop/tabs/AdminFairReceptionPanel.jsx
//
// Admin -> Târg Artfest -> Recepție produse.
// Scanerul USB 1D se comportă ca o tastatură: tastează codul + Enter în
// câmpul de scanare (focus automat). Recepția e trimisă cu Idempotency-Key,
// deci dublu click / Enter dublu / retry de rețea nu dublează nimic.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../../../lib/api";
import { selectPhotos, selectionMessage } from "../../../../lib/photoSelection.js";
import { canRetryImageUpload, prepareAndUploadImage } from "../../../../lib/productImages/prepareAndUploadImage.js";
import { PRODUCT_IMAGE_ACCEPT } from "../../../../lib/productImages/productImageRules.js";
import { prepareReceptionPhoto } from "./fairReceptionPhoto.js";
import shared from "../AdminDesktop.module.css";
import styles from "./AdminFairReception.module.css";
import FairCameraScanner from "./FairCameraScanner.jsx";
import { downloadLabelsPdf } from "../../../Vendor/Fair/fairInventory.js";
import { accessoriesListText, formatLeiPlain } from "../../../Vendor/Fair/fairAccessories.js";
import FairAccessoriesButton from "./FairAccessoriesDialog.jsx";
import FairReceptionCorrectionDialog from "./FairReceptionCorrectionDialog.jsx";
import { correctionSummary, receptionStatusLabel, replaceRow, rowReceiveAction } from "./adminFairReception.js";

const API = "/api/admin/artfest-fair/inventory";

// linie a unei participări anulate (același text ca pe server)
const RETURN_ONLY_TEXT = "Produs primit doar pentru retur – nu este disponibil pentru vânzare.";

const FILTERS = [
  { id: "all", label: "Toate" },
  { id: "to_receive", label: "De recepționat" },
  { id: "received", label: "Recepționate" },
  { id: "discrepancy", label: "Cu diferențe" },
  { id: "rejected", label: "Refuzate" },
  { id: "corrected", label: "Netrimise / deteriorate" },
  { id: "blocked", label: "Blocate de la vânzare" },
];

const STATUS_LABEL = {
  DRAFT: "Netrimis",
  SUBMITTED: "De recepționat",
  RECEIVED: "Recepționat",
  REJECTED: "Refuzat",
  CANCELLED: "Anulat",
  CLOSED: "Închis",
};

const MOVEMENT_LABEL = {
  RECEIVED: "Primit",
  REJECTED: "Refuzat la recepție",
  DAMAGED: "Deteriorat în stoc",
  LOST: "Lipsă",
  SOLD: "Vândut",
  SALE_REVERSED: "Vânzare anulată",
  RETURNED_TO_VENDOR: "Returnat vendorului",
  REJECTED_RETURNED_TO_VENDOR: "Refuzat, returnat vendorului",
  DAMAGED_RETURNED_TO_VENDOR: "Deteriorat, returnat vendorului",
  ADJUSTMENT_IN: "Corecție anulată (+)",
  ADJUSTMENT_OUT: "Corecție recepție (−)",
};

function newKey() {
  try {
    return crypto.randomUUID();
  } catch {
    return `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

function formatPrice(priceCents) {
  const value = Number(priceCents || 0) / 100;
  return `${Number.isInteger(value) ? value : value.toFixed(2).replace(".", ",")} lei`;
}

function formatDate(value) {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("ro-RO", { timeZone: "Europe/Bucharest" });
}

function differenceText(declared, received, rejected) {
  const delta = (Number(received) || 0) + (Number(rejected) || 0) - (Number(declared) || 0);
  if (!delta) return null;
  const n = Math.abs(delta);
  if (delta < 0) return n === 1 ? "Lipsește 1 bucată" : `Lipsesc ${n} bucăți`;
  return n === 1 ? "+1 bucată față de cantitatea declarată" : `+${n} bucăți față de cantitatea declarată`;
}

function errorMessage(err, fallback) {
  return err?.data?.message || err?.message || fallback;
}

/* ===================== Fotografii ===================== */

const MAX_RECEPTION_PHOTOS = 10;
const PHOTO_UPLOAD_ENDPOINT = `${API}/photos`;

/*
 * Fotografiile se optimizează în browser (max 2400 px, JPEG, orientare păstrată,
 * HEIC prin convertorul comun) și se trimit CÂTE UNA, pe rând, cu reîncercări
 * automate doar pentru erorile trecătoare (503 + Retry-After). Cele încărcate
 * rămân; cele eșuate apar separat, fiecare cu „Reîncearcă”. Formularul nu se
 * poate trimite cât timp se încarcă ceva (onBusyChange).
 */
function PhotoPicker({ urls, onChange, disabled, onBusyChange }) {
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [failed, setFailed] = useState([]); // [{ id, file, fingerprint, message, retryable }]
  const fingerprintsRef = useRef(new Map()); // URL încărcat -> amprenta fișierului (fără duplicate)
  const urlsRef = useRef(urls);
  urlsRef.current = urls;
  const busyRef = useRef(false);

  useEffect(() => {
    onBusyChange?.(uploading);
  }, [uploading, onBusyChange]);

  async function uploadAll(entries) {
    if (busyRef.current || !entries.length) return;
    busyRef.current = true;
    setUploading(true);
    const stillFailed = [];
    try {
      for (const [index, entry] of entries.entries()) {
        if (urlsRef.current.length >= MAX_RECEPTION_PHOTOS) break;
        setProgress(entries.length > 1 ? ` (${index + 1}/${entries.length})` : "");
        try {
          const url = await prepareAndUploadImage(entry.file, {
            endpoint: PHOTO_UPLOAD_ENDPOINT,
            fieldName: "files",
            prepare: prepareReceptionPhoto,
          });
          fingerprintsRef.current.set(url, entry.fingerprint);
          const next = [...urlsRef.current, url].slice(0, MAX_RECEPTION_PHOTOS);
          urlsRef.current = next;
          onChange(next);
        } catch (err) {
          stillFailed.push({
            ...entry,
            message: errorMessage(err, "Nu am putut încărca fotografia."),
            retryable: canRetryImageUpload(err),
          });
        }
      }
    } finally {
      busyRef.current = false;
      setUploading(false);
      setProgress("");
      setFailed((prev) => [...prev.filter((p) => !entries.some((e) => e.id === p.id)), ...stillFailed]);
    }
  }

  function onFiles(event) {
    const files = [...(event.target.files || [])];
    event.target.value = "";
    if (!files.length) return;
    const { accepted, rejected, fingerprints } = selectPhotos({
      existingCount: urls.length + failed.length,
      existingFingerprints: [...fingerprintsRef.current.values(), ...failed.map((f) => f.fingerprint)],
      incoming: files,
      max: MAX_RECEPTION_PHOTOS,
      // tipul real se verifică după conținut la pregătire (HEIC are adesea tip gol pe Android/Windows)
      accept: () => true,
    });
    setError(selectionMessage(rejected));
    uploadAll(accepted.map((file, i) => ({ id: `${fingerprints[i]}|${Date.now()}|${i}`, file, fingerprint: fingerprints[i] })));
  }

  return (
    <div className={styles.photos}>
      {urls.map((url) => (
        <span key={url} className={styles.photo}>
          <img src={url} alt="" />
          <button type="button" onClick={() => {
              fingerprintsRef.current.delete(url);
              onChange(urls.filter((u) => u !== url));
            }} aria-label="Elimină fotografia" disabled={disabled || uploading}>
            ×
          </button>
        </span>
      ))}
      <label className={styles.photoAdd}>
        <input type="file" accept={PRODUCT_IMAGE_ACCEPT} multiple onChange={onFiles} disabled={disabled || uploading} />
        {uploading ? `Se încarcă${progress}…` : urls.length ? "+ Adaugă mai multe fotografii" : "+ Fotografii"}
      </label>
      <span className={styles.muted}>
        Maximum {MAX_RECEPTION_PHOTOS} fotografii. Cele mari de pe telefon se micșorează automat; fiecare poate avea cel mult
        10 MB.
      </span>
      {failed.map((f) => (
        <span key={f.id} className={styles.fieldError} role="alert">
          {f.message}{" "}
          {f.retryable && (
            <button type="button" className={styles.ghostBtn} onClick={() => uploadAll([f])} disabled={disabled || uploading}>
              Reîncearcă
            </button>
          )}{" "}
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={() => setFailed((prev) => prev.filter((p) => p.id !== f.id))}
            disabled={uploading}
          >
            Renunță
          </button>
        </span>
      ))}
      {error && <span className={styles.fieldError} role="alert" style={{ whiteSpace: "pre-line" }}>{error}</span>}
    </div>
  );
}

/* ===================== Formular recepție ===================== */

/*
 * compact (fereastra „Recepționează” din tabel): aceleași câmpuri și același endpoint,
 * doar notițele și fotografiile sunt strânse sub „Notițe și fotografii (opțional)”.
 */
function ReceiveForm({ item, onDone, onError, compact = false, onBusyChange = null }) {
  const [receivedQty, setReceivedQty] = useState(String(item.declaredQty));
  const [rejectedQty, setRejectedQty] = useState("0");
  const [rejectedReason, setRejectedReason] = useState("");
  const [adminNotes, setAdminNotes] = useState("");
  const [photoUrls, setPhotoUrls] = useState([]);
  const [photosBusy, setPhotosBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [saving, setSaving] = useState(false);
  // apăsări repetate înainte de re-randare: blocate local; oricum aceeași cheie pe server
  const savingRef = useRef(false);
  // o cheie per operație: retrimiterile (dublu click, retry) folosesc aceeași cheie
  const keyRef = useRef(newKey());

  const diff = differenceText(item.declaredQty, receivedQty, rejectedQty);
  const needsReason = Number(rejectedQty) > 0;

  async function onSubmit(event) {
    event.preventDefault();
    if (savingRef.current || saving || photosBusy) return;
    savingRef.current = true;
    setSaving(true);
    onBusyChange?.(true);
    setFieldErrors({});
    try {
      const res = await api(`${API}/${encodeURIComponent(item.id)}/receive`, {
        method: "POST",
        headers: { "Idempotency-Key": keyRef.current },
        body: {
          receivedQty: Number(receivedQty),
          rejectedQty: Number(rejectedQty),
          rejectedReason: needsReason ? rejectedReason : undefined,
          adminNotes,
          photoUrls,
        },
      });
      onDone(
        res.item,
        res.replayed
          ? "Recepția era deja înregistrată."
          : res.returnOnly
            ? `Recepție înregistrată. ${RETURN_ONLY_TEXT}`
            : "Recepție înregistrată."
      );
    } catch (err) {
      setFieldErrors(err?.data?.fields || {});
      onError(errorMessage(err, "Recepția nu a reușit."), err?.data?.item);
    } finally {
      savingRef.current = false;
      setSaving(false);
      onBusyChange?.(false);
    }
  }

  const extras = (
    <>
      <label className={styles.field}>
        <span>Notițe interne (opțional)</span>
        <textarea rows={2} value={adminNotes} onChange={(e) => setAdminNotes(e.target.value)} maxLength={2000} />
      </label>

      <div className={styles.field}>
        <span>Fotografii (deteriorări / neconformități)</span>
        <PhotoPicker urls={photoUrls} onChange={setPhotoUrls} disabled={saving} onBusyChange={setPhotosBusy} />
      </div>
    </>
  );

  return (
    <form className={styles.form} onSubmit={onSubmit} noValidate>
      <div className={styles.formGrid}>
        <label className={styles.field}>
          <span>Primite (intră în stoc)</span>
          <input type="number" min={0} step={1} inputMode="numeric" value={receivedQty} onChange={(e) => setReceivedQty(e.target.value)} />
          {fieldErrors.receivedQty && <span className={styles.fieldError}>{fieldErrors.receivedQty}</span>}
        </label>
        <label className={styles.field}>
          <span>Refuzate la recepție</span>
          <input type="number" min={0} step={1} inputMode="numeric" value={rejectedQty} onChange={(e) => setRejectedQty(e.target.value)} />
        </label>
      </div>

      {diff && (
        <p className={styles.diffWarning} role="status">
          ⚠ {diff}. Diferența va fi înregistrată.
        </p>
      )}

      {needsReason && (
        <label className={styles.field}>
          <span>Motivul refuzului (obligatoriu, vizibil vendorului)</span>
          <input value={rejectedReason} onChange={(e) => setRejectedReason(e.target.value)} placeholder="ex.: ambalaj deteriorat" maxLength={500} />
          {fieldErrors.rejectedReason && <span className={styles.fieldError}>{fieldErrors.rejectedReason}</span>}
        </label>
      )}

      {compact ? (
        <details className={styles.receiveExtras}>
          <summary>Notițe și fotografii (opțional)</summary>
          {extras}
        </details>
      ) : (
        extras
      )}

      <div className={styles.formActions}>
        <button type="submit" className={styles.primaryBtn} disabled={saving || photosBusy}>
          {photosBusy ? "Se încarcă fotografiile…" : saving ? "Se înregistrează…" : item.returnOnly ? "Recepționează doar pentru retur" : "Confirmă recepția"}
        </button>
      </div>
    </form>
  );
}

/* ===================== Recepție din tabel ===================== */

/*
 * Butonul „Recepționează” de pe rând deschide aici ACELAȘI formular (ReceiveForm): aceeași rută
 * POST /inventory/:id/receive, aceleași validări, o cheie Idempotency-Key per fereastră.
 * Cantitatea primită e precompletată cu cea declarată și se poate micșora.
 */
/*
 * POS → „Caută produs” folosește aceeași fereastră cu lineId: linia se citește întâi de la server
 * (GET /inventory/:id), deci starea și eligibilitatea sunt verificate înainte de confirmare.
 * Fereastra se randează în document.body (deasupra altor ferestre, ex. căutarea din POS).
 */
export function ReceiveDialog({ row: givenRow = null, lineId = null, onDone, onClose }) {
  const [loaded, setLoaded] = useState(null);
  const [loadError, setLoadError] = useState("");
  const row = givenRow || loaded;

  useEffect(() => {
    if (givenRow || !lineId) return undefined;
    let cancelled = false;
    api(`${API}/${encodeURIComponent(lineId)}`)
      .then((res) => !cancelled && setLoaded(res.item))
      .catch((err) => !cancelled && setLoadError(errorMessage(err, "Produsul nu a putut fi verificat.")));
    return () => {
      cancelled = true;
    };
  }, [givenRow, lineId]);

  // la eroare (ex. recepționat între timp), linia citită se reîmprospătează => starea reală
  const handleDone = (item, message, failedId) => {
    if (!givenRow && !item && failedId) {
      api(`${API}/${encodeURIComponent(failedId)}`)
        .then((res) => setLoaded(res.item))
        .catch(() => {});
    }
    onDone(item, message, failedId);
  };

  const body = row ? (
    <ReceiveDialogBody row={row} onDone={handleDone} onClose={onClose} />
  ) : (
    <div className={styles.cameraBackdrop} role="dialog" aria-modal="true" aria-label="Recepționează produsul">
      <div className={styles.receiveBox}>
        <div className={styles.cameraHead}>
          <strong>Recepționează</strong>
          <button type="button" className={styles.ghostBtn} onClick={onClose}>
            Închide
          </button>
        </div>
        {loadError ? (
          <p className={styles.errorText} role="alert">
            {loadError}
          </p>
        ) : (
          <p className={styles.muted}>Se verifică produsul…</p>
        )}
      </div>
    </div>
  );
  return typeof document === "undefined" ? body : createPortal(body, document.body);
}

function ReceiveDialogBody({ row, onDone, onClose }) {
  const [error, setError] = useState("");
  const busyRef = useRef(false);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape" && !busyRef.current) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const canReceive = rowReceiveAction(row).kind === "receive";
  return (
    <div
      className={styles.cameraBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={`Recepționează ${row.title}`}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busyRef.current) onClose();
      }}
    >
      <div className={styles.receiveBox}>
        <div className={styles.cameraHead}>
          <strong>Recepționează</strong>
          <button type="button" className={styles.ghostBtn} onClick={() => !busyRef.current && onClose()}>
            Închide
          </button>
        </div>
        <div>
          <strong>{row.title}</strong>
          {row.variantLabel && <div className={styles.muted}>{row.variantLabel}</div>}
          <div className={styles.muted}>
            {row.vendor?.name || "—"} · <span className={styles.code}>{row.barcodeDisplay}</span> · declarat {row.declaredQty} buc.
          </div>
        </div>
        {row.returnOnly && (
          <p className={styles.errorText} role="status">
            Participarea vendorului a fost anulată. Produsul se recepționează doar pentru retur.
          </p>
        )}
        {error && (
          <p className={styles.errorText} role="alert">
            {error}
          </p>
        )}
        {canReceive ? (
          <ReceiveForm
            key={row.id}
            item={row}
            compact
            onBusyChange={(busy) => {
              busyRef.current = busy;
            }}
            onDone={(item, message) => onDone(item, message)}
            onError={(message) => {
              setError(message);
              // starea reală a rândului (ex. recepționat între timp din alt dispozitiv)
              onDone(null, null, row.id);
            }}
          />
        ) : (
          <p className={styles.muted}>
            {row.status === "SUBMITTED"
              ? "Produsul nu poate fi recepționat acum: participarea vânzătorului nu este aprobată sau produsul nu aparține târgului activ."
              : "Produsul a fost deja recepționat."}
          </p>
        )}
      </div>
    </div>
  );
}

/* ===================== Acțiuni după recepție ===================== */

function DamageForm({ item, onDone, onError, onCancel }) {
  const [quantity, setQuantity] = useState("1");
  const [reason, setReason] = useState("");
  const [photoUrls, setPhotoUrls] = useState([]);
  const [photosBusy, setPhotosBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  // rezervări online rămase fără stoc: serverul cere confirmarea explicită a cantității rezervate
  const [reservations, setReservations] = useState(null);
  const keyRef = useRef(newKey());

  async function onSubmit(event) {
    event.preventDefault();
    if (saving || photosBusy) return;
    setSaving(true);
    try {
      const res = await api(`${API}/${encodeURIComponent(item.id)}/damage`, {
        method: "POST",
        headers: { "Idempotency-Key": keyRef.current },
        body: { quantity: Number(quantity), reason, photoUrls, ...(reservations ? { confirmedReservedQty: reservations.reservedQty } : {}) },
      });
      onDone(res.item, "Deteriorare înregistrată.");
    } catch (err) {
      const affected = err?.data?.error === "reservations_affected" ? err.data.problems?.[0] : null;
      setReservations(affected ? { ...affected, message: err.data.message } : null);
      if (!affected) onError(errorMessage(err, "Nu am putut înregistra deteriorarea."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className={styles.subForm} onSubmit={onSubmit} noValidate>
      <strong>Marchează bucăți deteriorate (după intrarea în stoc)</strong>
      <div className={styles.formGrid}>
        <label className={styles.field}>
          <span>Cantitate (din {item.availableQty} disponibile)</span>
          <input type="number" min={1} max={item.availableQty} step={1} value={quantity} onChange={(e) => {
              setQuantity(e.target.value);
              setReservations(null);
            }} />
        </label>
        <label className={styles.field}>
          <span>Motiv (obligatoriu)</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        </label>
      </div>
      <PhotoPicker urls={photoUrls} onChange={setPhotoUrls} disabled={saving} onBusyChange={setPhotosBusy} />
      {reservations && (
        <div className={styles.reservationAlert} role="alert">
          {reservations.message}
        </div>
      )}
      <div className={styles.formActions}>
        <button type="button" className={styles.ghostBtn} onClick={onCancel} disabled={saving}>
          Renunță
        </button>
        <button type="submit" className={styles.dangerBtn} disabled={saving || photosBusy}>
          {photosBusy ? "Se încarcă fotografiile…" : saving ? "Se înregistrează…" : reservations ? "Confirm: marchează deteriorat" : "Marchează deteriorat"}
        </button>
      </div>
    </form>
  );
}

function ItemCard({ item, onUpdated, onError, onCorrect }) {
  const [mode, setMode] = useState(null); // "damage" | "block" | "cancel"
  const [reason, setReason] = useState("");
  // anulare linie în tranzit: coletul pierdut => stocul NU revine online
  const [lostInTransit, setLostInTransit] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setMode(null);
    setReason("");
    setLostInTransit(false);
  }, [item.id]);

  async function post(path, body, success) {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api(`${API}/${encodeURIComponent(item.id)}/${path}`, { method: "POST", body });
      onUpdated(res.item, success);
      setMode(null);
      setReason("");
    } catch (err) {
      onError(errorMessage(err, "Acțiunea nu a reușit."));
    } finally {
      setBusy(false);
    }
  }

  // etichete: același generator (PDF) ca la vendor; după generare, starea etichetei se reîncarcă
  async function labelAction(path, filename, success) {
    if (busy) return;
    setBusy(true);
    try {
      await downloadLabelsPdf(path, filename);
      const res = await api(`${API}/${encodeURIComponent(item.id)}`);
      onUpdated(res.item, success);
    } catch (err) {
      onError(errorMessage(err, "Nu am putut genera etichetele."));
    } finally {
      setBusy(false);
    }
  }

  const received = item.status === "RECEIVED" || item.status === "REJECTED";

  return (
    <section className={styles.card} aria-label={`Produs ${item.barcodeDisplay}`}>
      <div className={styles.cardTop}>
        {item.imageUrl ? <img className={styles.image} src={item.imageUrl} alt="" /> : <span className={styles.image} />}
        <div className={styles.cardText}>
          <div className={styles.titleRow}>
            <h3>{item.title}</h3>
            <span className={`${styles.badge} ${styles[`status_${item.status}`] || ""}`}>{receptionStatusLabel(item, STATUS_LABEL)}</span>
            {item.returnOnly ? (
              <span className={`${styles.badge} ${styles.status_REJECTED}`}>Doar pentru retur</span>
            ) : (
              item.saleBlocked && <span className={`${styles.badge} ${styles.status_REJECTED}`}>Blocat de la vânzare</span>
            )}
          </div>
          {item.variantLabel && <p className={styles.muted}>{item.variantLabel}</p>}
          {item.isManual && <p className={styles.muted}>Adăugat manual (nu există în magazinul online)</p>}
          <dl className={styles.facts}>
            <div><dt>Vendor</dt><dd>{item.vendor?.name || "—"}{item.storeName ? ` · ${item.storeName}` : ""}</dd></div>
            <div><dt>Declarat</dt><dd>{item.declaredQty}</dd></div>
            <div><dt>Preț</dt><dd>{formatPrice(item.priceCents)}</dd></div>
            <div><dt>Cod</dt><dd className={styles.code}>{item.barcodeDisplay}</dd></div>
            {received && (
              <>
                <div><dt>Primit</dt><dd>{item.receivedQty}</dd></div>
                {item.notSentQty > 0 && <div><dt>Netrimis</dt><dd>{item.notSentQty}</dd></div>}
                <div><dt>Refuzat</dt><dd>{item.rejectedQty}</dd></div>
                <div><dt>Deteriorat</dt><dd>{item.damagedQty}{item.damagedReturnedQty ? ` (returnat ${item.damagedReturnedQty})` : ""}</dd></div>
                <div><dt>Disponibil</dt><dd>{item.availableQty}</dd></div>
                <div><dt>Recepționat la</dt><dd>{formatDate(item.receivedAt)}</dd></div>
              </>
            )}
          </dl>
          {item.difference?.text && <p className={styles.diffWarning}>⚠ {item.difference.text}</p>}
          {!item.belongsToActiveFair && <p className={styles.errorText}>Produsul nu aparține târgului activ.</p>}
          {item.returnOnly && (
            <p className={styles.errorText} role="status">
              {item.status === "SUBMITTED"
                ? "Participarea vendorului a fost anulată. La sosire, produsul se recepționează doar pentru retur."
                : RETURN_ONLY_TEXT}
            </p>
          )}
        </div>
      </div>

      {item.warnings?.length > 0 && (
        <ul className={styles.warnings}>
          {item.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}

      {item.actions?.canReceive && item.belongsToActiveFair && (
        <ReceiveForm key={item.id} item={item} onDone={onUpdated} onError={onError} />
      )}

      {received && (
        <div className={styles.actions}>
          {item.actions.canCorrect && (
            <button type="button" className={styles.ghostBtn} onClick={() => onCorrect(item.id)} disabled={busy}>
              Corectează recepția
            </button>
          )}
          {item.actions.canMarkDamaged && (
            <button type="button" className={styles.ghostBtn} onClick={() => setMode("damage")} disabled={busy}>
              Marchează deteriorat
            </button>
          )}
          {item.actions.canBlock && (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => {
                setMode("block");
                setReason(item.eligibility?.eligible === false ? "Produsul nu mai este eligibil pe Artfest." : "");
              }}
              disabled={busy}
            >
              Blochează de la vânzare
            </button>
          )}
          {item.actions.canUnblock && (
            <button type="button" className={styles.ghostBtn} onClick={() => post("unblock", {}, "Produsul a fost deblocat.")} disabled={busy}>
              Deblochează
            </button>
          )}
        </div>
      )}

      {/* „Ambalare și accesorii” (Artfest), per bucată: doar produsele participanților */}
      {item.accessories?.editable && (
        <div className={styles.actions}>
          <FairAccessoriesButton line={item} onSaved={(updated) => updated && onUpdated(updated, "Accesoriile au fost salvate (doar vânzările viitoare).")} />
          {item.accessories.unitCents > 0 && (
            <span>
              {accessoriesListText(item.accessories.items)} = {formatLeiPlain(item.accessories.unitCents)} / buc.
              {item.pricing?.vendorNetCents != null ? ` · vânzătorul primește ${formatLeiPlain(item.pricing.vendorNetCents)} / buc. la prețul etichetei` : ""}
            </span>
          )}
        </div>
      )}

      {item.actions?.canPrintLabel && (
        <div className={styles.actions}>
          {item.label?.state === "outdated" && <span className={styles.errorText}>Eticheta are un preț vechi - regenereaz-o.</span>}
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={busy}
            onClick={() =>
              labelAction(
                `${API}/${encodeURIComponent(item.id)}/label.pdf`,
                `eticheta-${item.barcode}.pdf`,
                item.label?.state === "outdated" ? "Eticheta a fost regenerată." : "Eticheta a fost generată."
              )
            }
          >
            Generează eticheta
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={busy}
            onClick={() =>
              labelAction(
                `${API}/labels.pdf?vendorId=${encodeURIComponent(item.vendor?.id || "")}`,
                "etichete-vendor-targ-artfest.pdf",
                `Etichetele vendorului ${item.vendor?.name || ""} au fost generate.`
              )
            }
          >
            Etichete vendor
          </button>
        </div>
      )}

      {item.actions?.canCancel && mode !== "cancel" && (
        <div className={styles.actions}>
          <button type="button" className={styles.dangerGhostBtn} onClick={() => setMode("cancel")} disabled={busy}>
            Anulează linia (eliberează stocul online)
          </button>
        </div>
      )}

      {mode === "damage" && (
        <DamageForm item={item} onDone={(next, msg) => { onUpdated(next, msg); setMode(null); }} onError={onError} onCancel={() => setMode(null)} />
      )}

      {(mode === "block" || mode === "cancel") && (
        <form
          className={styles.subForm}
          onSubmit={(e) => {
            e.preventDefault();
            if (mode === "block") post("block", { reason }, "Produsul a fost blocat de la vânzare.");
            else
              post(
                "cancel",
                { reason, releaseOnline: !lostInTransit },
                lostInTransit
                  ? "Linia a fost anulată; stocul online NU a fost readăugat (colet pierdut)."
                  : "Linia a fost anulată, iar stocul online a fost eliberat."
              );
          }}
        >
          <label className={styles.field}>
            <span>{mode === "block" ? "Motivul blocării (obligatoriu)" : "Motivul anulării (opțional)"}</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} autoFocus />
          </label>
          {mode === "cancel" && (
            <label className={styles.checkboxRow}>
              <input type="checkbox" checked={lostInTransit} onChange={(e) => setLostInTransit(e.target.checked)} />
              <span>Coletul s-a pierdut pe drum (stocul NU revine online)</span>
            </label>
          )}
          <div className={styles.formActions}>
            <button type="button" className={styles.ghostBtn} onClick={() => setMode(null)} disabled={busy}>
              Renunță
            </button>
            <button type="submit" className={styles.dangerBtn} disabled={busy}>
              {mode === "block" ? "Blochează" : "Anulează linia"}
            </button>
          </div>
        </form>
      )}

      {item.movements?.length > 0 && (
        <div className={styles.history}>
          <strong>Istoric stoc</strong>
          <ul>
            {item.movements.map((m) => (
              <li key={m.id}>
                <span>{formatDate(m.createdAt)}</span> · {MOVEMENT_LABEL[m.type] || m.type}: {m.quantity}
                {m.reason ? ` — ${m.reason}` : ""}
                {m.photoUrls?.length > 0 && (
                  <span className={styles.historyPhotos}>
                    {m.photoUrls.map((url) => (
                      <a key={url} href={url} target="_blank" rel="noreferrer">
                        <img src={url} alt="" />
                      </a>
                    ))}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/* ===================== Panou ===================== */

export default function AdminFairReceptionPanel() {
  const [code, setCode] = useState("");
  const [current, setCurrent] = useState(null);
  const [scanError, setScanError] = useState("");
  const [notice, setNotice] = useState("");
  const [filter, setFilter] = useState("to_receive");
  const [search, setSearch] = useState("");
  const [list, setList] = useState({ items: [], counts: {} });
  const [loadingList, setLoadingList] = useState(true);
  const [receiveRowId, setReceiveRowId] = useState(null);
  const [correctLineId, setCorrectLineId] = useState(null);
  const closeCorrection = useCallback(() => setCorrectLineId(null), []);
  const scanRef = useRef(null);

  const focusScan = useCallback(() => {
    requestAnimationFrame(() => scanRef.current?.focus());
  }, []);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    try {
      const params = new URLSearchParams({ filter });
      if (search.trim()) params.set("q", search.trim());
      setList(await api(`${API}?${params.toString()}`));
    } catch (err) {
      setScanError(errorMessage(err, "Nu am putut încărca inventarul."));
    } finally {
      setLoadingList(false);
    }
  }, [filter, search]);

  useEffect(() => {
    const t = setTimeout(loadList, 250);
    return () => clearTimeout(t);
  }, [loadList]);

  useEffect(() => {
    focusScan();
  }, [focusScan]);

  async function lookup(raw) {
    const value = String(raw || "").trim();
    if (!value) return;
    setScanError("");
    setNotice("");
    try {
      const res = await api(`${API}/by-barcode/${encodeURIComponent(value)}`);
      setCurrent(res.item);
    } catch (err) {
      setCurrent(err?.data?.item || null);
      setScanError(errorMessage(err, "Codul nu a fost găsit."));
    } finally {
      setCode("");
      focusScan();
    }
  }

  // camera telefonului: QR -> același cod AF -> EXACT același lookup ca scannerul USB
  const [cameraOpen, setCameraOpen] = useState(false);
  const [allLabelsBusy, setAllLabelsBusy] = useState(false);
  const lookupRef = useRef(lookup);
  lookupRef.current = lookup;
  const onCameraCode = useCallback((value) => {
    setCameraOpen(false);
    lookupRef.current(value);
  }, []);
  const cameraSupported = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

  async function open(id) {
    setScanError("");
    setNotice("");
    try {
      const res = await api(`${API}/${encodeURIComponent(id)}`);
      setCurrent(res.item);
    } catch (err) {
      setScanError(errorMessage(err, "Nu am putut încărca produsul."));
    }
  }

  function onUpdated(item, message) {
    if (item) setCurrent(item);
    setScanError("");
    setNotice(message || "");
    loadList();
    focusScan();
  }

  /*
   * Recepție din tabel: rândul se actualizează pe loc cu linia întoarsă de server (rămâne vizibil,
   * cu „Recepționat”, chiar în filtrul „De recepționat”); numărătorile se reîncarcă de la server.
   * La eroare (item null): se reîncarcă doar rândul, ca să arate starea reală.
   */
  async function onRowReceived(item, message, failedId) {
    let fresh = item;
    if (!fresh && failedId) {
      try {
        fresh = (await api(`${API}/${encodeURIComponent(failedId)}`)).item;
      } catch {
        fresh = null;
      }
    }
    if (item) {
      setReceiveRowId(null);
      setScanError("");
      setNotice(`${item.title}: ${message || "Recepție înregistrată."}`);
      setCurrent((cur) => (cur?.id === item.id ? item : cur));
    }
    // întâi rândul (butonul dispare imediat), apoi numărătorile
    setList((prev) => replaceRow(prev, fresh));
    try {
      const params = new URLSearchParams({ filter });
      if (search.trim()) params.set("q", search.trim());
      const { counts } = await api(`${API}?${params.toString()}`);
      if (counts) setList((prev) => ({ ...prev, counts }));
    } catch {
      // numărătorile rămân cele vechi până la următoarea reîncărcare
    }
  }

  function onError(message, item) {
    if (item) setCurrent(item);
    setNotice("");
    setScanError(message);
  }

  const counts = list.counts || {};
  const rows = useMemo(() => list.items || [], [list.items]);

  return (
    <div className={styles.panel}>
      <form
        className={styles.scanBar}
        onSubmit={(e) => {
          e.preventDefault();
          lookup(code);
        }}
      >
        <label htmlFor="fair-scan" className={styles.scanLabel}>
          Scanează codul de bare
        </label>
        <div className={styles.scanRow}>
          <input
            id="fair-scan"
            ref={scanRef}
            className={styles.scanInput}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Scanează sau tastează codul AF și apasă Enter"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="characters"
            spellCheck={false}
            inputMode="text"
          />
          <button type="submit" className={styles.primaryBtn}>
            Caută
          </button>
        </div>
        <button
          type="button"
          className={styles.ghostBtn}
          disabled={allLabelsBusy}
          onClick={async () => {
            setAllLabelsBusy(true);
            setScanError("");
            try {
              await downloadLabelsPdf(`${API}/labels.pdf`, "etichete-targ-artfest.pdf");
              setNotice("Etichetele târgului au fost generate (A4, 3 × 8, câte una pe bucată).");
              loadList();
            } catch (err) {
              setScanError(errorMessage(err, "Nu am putut genera etichetele."));
            } finally {
              setAllLabelsBusy(false);
            }
          }}
        >
          {allLabelsBusy ? "Se generează…" : "Toate etichetele târgului"}
        </button>
        {cameraSupported && (
          <button
            type="button"
            className={styles.cameraBtn}
            onClick={() => {
              setScanError("");
              setNotice("");
              setCameraOpen(true);
            }}
          >
            Scanează cu camera
          </button>
        )}
      </form>
      {cameraOpen && <FairCameraScanner onCode={onCameraCode} onClose={() => { setCameraOpen(false); focusScan(); }} />}

      {notice && (
        <div className={styles.notice} role="status">
          {notice}
        </div>
      )}
      {scanError && (
        <div className={shared.error} role="alert">
          {scanError}
        </div>
      )}

      {current && <ItemCard item={current} onUpdated={onUpdated} onError={onError} onCorrect={setCorrectLineId} />}

      <div className={styles.filters} role="tablist" aria-label="Filtre inventar">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={filter === f.id}
            className={`${styles.filter} ${filter === f.id ? styles.filterActive : ""}`}
            onClick={() => setFilter(f.id)}
          >
            {f.label} <span>{counts[f.id] ?? 0}</span>
          </button>
        ))}
        <input
          className={styles.search}
          placeholder="Caută produs, vendor sau cod"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Caută în inventar"
        />
      </div>

      {rows.length === 0 ? (
        <p className={shared.subtle}>{loadingList ? "Se încarcă…" : "Nu există produse pentru acest filtru."}</p>
      ) : (
        <div className={shared.tableWrapper}>
          <table className={shared.table}>
            <thead>
              <tr>
                <th>Produs</th>
                <th>Vendor</th>
                <th>Cod</th>
                <th>Declarat</th>
                <th>Primit</th>
                <th>Refuzat</th>
                <th>Diferență</th>
                <th>Status</th>
                <th>Acțiune</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className={styles.row} onClick={() => open(row.id)}>
                  <td>
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={(e) => {
                        e.stopPropagation();
                        open(row.id);
                      }}
                    >
                      {row.title}
                    </button>
                    {row.variantLabel && <div className={styles.muted}>{row.variantLabel}</div>}
                    {row.isManual && <div className={styles.muted}>Adăugat manual</div>}
                  </td>
                  <td>{row.vendor?.name || "—"}</td>
                  <td className={styles.code}>{row.barcodeDisplay}</td>
                  <td>{row.declaredQty}</td>
                  <td>{row.status === "SUBMITTED" ? "—" : row.receivedQty}</td>
                  <td>{row.status === "SUBMITTED" ? "—" : row.rejectedQty}</td>
                  <td>{row.difference?.text || "—"}</td>
                  <td>
                    {receptionStatusLabel(row, STATUS_LABEL)}
                    {row.returnOnly ? " · doar retur" : row.saleBlocked ? " · blocat" : ""}
                    {row.eligibility?.eligible === false ? " · neeligibil" : ""}
                    {correctionSummary(row) && <div className={styles.correctionTag}>{correctionSummary(row)}</div>}
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    {(() => {
                      const action = rowReceiveAction(row);
                      if (action.kind === "receive") {
                        return (
                          <button
                            type="button"
                            className={styles.primaryBtn}
                            onClick={() => setReceiveRowId(row.id)}
                            aria-label={`Recepționează ${row.title}`}
                          >
                            Recepționează
                          </button>
                        );
                      }
                      if (action.kind === "received") {
                        return (
                          <div className={styles.rowActions}>
                            {!row.fullyNotSent && <span className={styles.receivedState}>✓ {action.text}</span>}
                            {row.actions?.canCorrect && (
                              <button
                                type="button"
                                className={styles.ghostBtn}
                                onClick={() => setCorrectLineId(row.id)}
                                aria-label={`Corectează recepția: ${row.title}`}
                              >
                                Corectează recepția
                              </button>
                            )}
                          </div>
                        );
                      }
                      return "—";
                    })()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {(() => {
        const row = receiveRowId ? rows.find((r) => r.id === receiveRowId) : null;
        return row ? <ReceiveDialog row={row} onDone={onRowReceived} onClose={() => setReceiveRowId(null)} /> : null;
      })()}
      {correctLineId && (
        <FairReceptionCorrectionDialog key={correctLineId} lineId={correctLineId} onSaved={onRowReceived} onClose={closeCorrection} />
      )}
    </div>
  );
}
