// src/components/ProductPhotoUploader/ProductPhotoUploader.jsx
//
// Selectorul de fotografii COMUN pentru produse (Smart Listing - adăugare și
// editare). Afișează coada din useProductImageQueue: previzualizări, status
// per fotografie (în așteptare / se pregătește / se încarcă N% / încărcată /
// eroare), „Reîncearcă” individual, eliminare, mutare, fotografie principală.
// Eșecul unei fotografii nu blochează restul formularului.
// Editorul vizual: contor N/limită, reordonare prin tragere (desktop) sau săgeți (tastatură / telefon),
// previzualizare mare la apăsarea pe fotografie (fără a schimba fișierul).

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  ACCEPTED_FORMATS_LABEL,
  MAX_PRODUCT_IMAGE_BYTES,
  MAX_PRODUCT_SOURCE_BYTES,
  PRODUCT_IMAGE_ACCEPT,
  formatBytes,
} from "../../lib/productImages/productImageRules.js";
import styles from "./ProductPhotoUploader.module.css";

const STATUS_TEXT = {
  queued: "În așteptare",
  processing: "Se pregătește fotografia…",
  uploading: "Se încarcă…",
};

function statusLabel(item) {
  if (item.status === "processing" && item.stage === "optimizing") return "Se optimizează fotografia…";
  if (item.status === "uploading" && Number.isFinite(item.progress) && item.progress > 0 && item.progress < 1) {
    return `Se încarcă ${Math.round(item.progress * 100)}%`;
  }
  if (item.status === "uploading" && item.progress === 1) return "Se finalizează…";
  return STATUS_TEXT[item.status] || "";
}

/* bara de progres: la încărcare și la optimizarea pe tile-uri (când se poate măsura) */
function showProgress(item) {
  return Number.isFinite(item.progress) && (item.status === "uploading" || (item.status === "processing" && item.stage === "optimizing"));
}

function Thumb({ item, resolveUrl }) {
  const [broken, setBroken] = useState(false);
  const src = item.status === "done" && item.url ? resolveUrl(item.url) : item.previewUrl;

  // HEIC în Chrome / Firefox: browserul nu îl poate previzualiza înainte de conversie
  if (!src || broken) {
    return (
      <span className={styles.placeholder} aria-hidden="true">
        <span className={styles.placeholderIcon}>🖼️</span>
        <span className={styles.placeholderName}>{item.name || "Fotografie"}</span>
      </span>
    );
  }
  return <img src={src} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />;
}

/* previzualizarea mare: peste fereastra editorului (Smart Listing are z-index 1000000) */
function Lightbox({ items, index, resolveUrl, onClose, onNavigate, zIndex }) {
  const item = items[index];
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowRight") onNavigate(1);
      else if (event.key === "ArrowLeft") onNavigate(-1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, onNavigate]);
  if (!item || typeof document === "undefined") return null;
  const src = item.status === "done" && item.url ? resolveUrl(item.url) : item.previewUrl;
  return createPortal(
    <div className={styles.lightbox} style={{ zIndex }} role="dialog" aria-modal="true" aria-label={`Fotografia ${index + 1} din ${items.length}`} onClick={onClose}>
      <div className={styles.lightboxInner} onClick={(event) => event.stopPropagation()}>
        <div className={styles.lightboxHead}>
          <strong>
            Fotografia {index + 1} din {items.length}
            {index === 0 ? " · principală" : ""}
          </strong>
          <button type="button" className={styles.lightboxClose} onClick={onClose} aria-label="Închide previzualizarea" autoFocus>
            ×
          </button>
        </div>
        {src ? <img className={styles.lightboxImg} src={src} alt="" /> : <p className={styles.muted}>Previzualizarea nu este disponibilă pentru acest fișier.</p>}
        {items.length > 1 ? (
          <div className={styles.lightboxNav}>
            <button type="button" onClick={() => onNavigate(-1)} disabled={index === 0}>
              ‹ Anterioara
            </button>
            <button type="button" onClick={() => onNavigate(1)} disabled={index === items.length - 1}>
              Următoarea ›
            </button>
          </div>
        ) : null}
      </div>
    </div>,
    document.body
  );
}

/**
 * @param {{
 *   queue: ReturnType<import("../../lib/productImages/productImageQueue.js").createProductImageQueue>,
 *   state: object,
 *   resolveUrl?: (url: string) => string,
 *   minPhotos?: number,
 *   disabled?: boolean,
 *   showCamera?: boolean,
 *   idPrefix?: string,
 *   renderItemExtra?: (item: object, index: number) => import("react").ReactNode,
 * }} props
 */
export default function ProductPhotoUploader({
  queue,
  state,
  resolveUrl = (url) => url,
  minPhotos = 0,
  disabled = false,
  showCamera = true,
  idPrefix = "photos",
  renderItemExtra = null, // acțiuni suplimentare per fotografie (ex. AI în editorul de produs)
  lightboxZIndex = 1000150,
  allowAdd = true, // Admin: doar fotografiile existente (fără adăugare)
}) {
  const [dragging, setDragging] = useState(false);
  const [dragId, setDragId] = useState(null); // fotografia trasă pentru reordonare
  const [dropIndex, setDropIndex] = useState(null);
  const [zoomIndex, setZoomIndex] = useState(null);
  const [messages, setMessages] = useState([]);
  const [announce, setAnnounce] = useState("");

  const { items, remaining, maxPhotos, pendingCount, failedCount, doneCount } = state;
  const full = remaining <= 0;

  async function handleFiles(fileList) {
    if (disabled) return;
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const result = await queue.addFiles(files);
    setMessages(result.rejected.map((entry) => entry.message));
    if (result.added) {
      setAnnounce(`${result.added === 1 ? "O fotografie adăugată" : `${result.added} fotografii adăugate`} în coada de încărcare.`);
    }
  }

  const inputProps = (extra = {}) => ({
    type: "file",
    accept: PRODUCT_IMAGE_ACCEPT,
    className: styles.visuallyHidden,
    disabled: disabled || full,
    onChange: (event) => {
      handleFiles(event.target.files);
      event.target.value = "";
    },
    ...extra,
  });

  const canRemove = items.length > minPhotos;
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
  const endDrag = () => {
    setDragId(null);
    setDropIndex(null);
  };

  return (
    <div className={styles.root}>
      <div className={styles.galleryHead}>
        <span className={styles.counter} aria-live="polite">
          <strong>{items.length}</strong>/{maxPhotos} fotografii
        </span>
        {items.length > 1 ? <span className={styles.muted}>Trage fotografiile pentru a schimba ordinea.</span> : null}
      </div>

      {allowAdd ? (
      <>
      <div className={`${styles.pickers} ${items.length ? styles.pickersCompact : ""}`}>
        <label
          className={`${styles.dropzone} ${dragging ? styles.dropzoneActive : ""} ${full || disabled ? styles.dropzoneDisabled : ""}`}
          onDragOver={(event) => {
            event.preventDefault();
            if (!full && !disabled) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            handleFiles(event.dataTransfer?.files);
          }}
        >
          <input {...inputProps({ multiple: true, "aria-describedby": `${idPrefix}-rules` })} />
          <span className={styles.dropIcon} aria-hidden="true">
            🖼️
          </span>
          <strong>
            {full
              ? `Ai atins limita de ${maxPhotos} fotografii`
              : items.length
                ? "Adaugă mai multe fotografii"
                : "Alege fotografii din galerie"}
          </strong>
          {!full ? <span className={styles.muted}>sau trage-le aici · poți alege mai multe deodată</span> : null}
        </label>

        {showCamera ? (
          <label className={`${styles.cameraBtn} ${full || disabled ? styles.dropzoneDisabled : ""}`}>
            <input {...inputProps({ accept: "image/*", capture: "environment" })} />
            📷 Fă o poză
          </label>
        ) : null}
      </div>

      <p id={`${idPrefix}-rules`} className={styles.rules}>
        {ACCEPTED_FORMATS_LABEL} · până la {maxPhotos} fotografii · maximum {formatBytes(MAX_PRODUCT_SOURCE_BYTES)} per
        fotografie aleasă. Fotografiile mari sunt optimizate automat (trimise la maximum{" "}
        {formatBytes(MAX_PRODUCT_IMAGE_BYTES)}), fără să le micșorezi tu.
      </p>
      </>
      ) : null}

      <p className={styles.visuallyHidden} aria-live="polite">
        {announce}
      </p>

      {messages.length ? (
        <ul className={styles.messages} role="alert">
          {messages.map((message, index) => (
            <li key={`${index}-${message}`}>{message}</li>
          ))}
        </ul>
      ) : null}

      {items.length ? (
        <>
          {allowAdd ? (
          <p className={styles.summary} aria-live="polite">
            {doneCount} din {items.length} încărcate
            {pendingCount ? ` · ${pendingCount} în lucru` : ""}
            {failedCount ? ` · ${failedCount} cu eroare` : ""}
            {failedCount > 1 ? (
              <button type="button" className={styles.linkBtn} onClick={() => queue.retryAll()}>
                Reîncearcă toate
              </button>
            ) : null}
          </p>
          ) : null}

          <ul className={styles.grid}>
            {items.map((item, index) => {
              const position = index + 1;
              const busy = item.status !== "done" && item.status !== "error";
              return (
                <li
                  key={item.id}
                  className={`${styles.card} ${item.status === "error" ? styles.cardError : ""} ${index === 0 ? styles.cardMain : ""} ${dragId === item.id ? styles.cardDragging : ""} ${dropIndex === index && dragId && dragId !== item.id ? styles.cardDropTarget : ""}`}
                  data-status={item.status}
                  draggable={!disabled && items.length > 1}
                  onDragStart={(event) => {
                    setDragId(item.id);
                    event.dataTransfer.effectAllowed = "move";
                    try {
                      event.dataTransfer.setData("text/plain", item.id);
                    } catch {
                      /* unele browsere nu permit */
                    }
                  }}
                  onDragOver={(event) => {
                    if (!dragId || hasFiles(event)) return;
                    event.preventDefault();
                    if (dropIndex !== index) setDropIndex(index);
                  }}
                  onDrop={(event) => {
                    if (hasFiles(event)) {
                      event.preventDefault();
                      handleFiles(event.dataTransfer?.files);
                      endDrag();
                      return;
                    }
                    if (!dragId) return;
                    event.preventDefault();
                    if (dragId !== item.id) {
                      queue.moveTo(dragId, index);
                      setAnnounce(`Fotografia a fost mutată pe poziția ${position}.`);
                    }
                    endDrag();
                  }}
                  onDragEnd={endDrag}
                >
                  <div className={styles.media}>
                    <button
                      type="button"
                      className={styles.zoomBtn}
                      onClick={() => setZoomIndex(index)}
                      aria-label={`Vezi mare fotografia ${position}`}
                      title="Vezi mare"
                    >
                      <Thumb item={item} resolveUrl={resolveUrl} />
                    </button>

                    {index === 0 ? <span className={styles.mainBadge}>★ Principală</span> : null}

                    {busy ? (
                      <span className={styles.overlay} role="status">
                        <span className={styles.spinner} aria-hidden="true" />
                        {statusLabel(item)}
                        {showProgress(item) ? (
                          <span className={styles.progress} aria-hidden="true">
                            <span style={{ width: `${Math.round(item.progress * 100)}%` }} />
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </div>

                  {item.status === "error" ? (
                    <div className={styles.errorBox} role="alert">
                      <span>{item.error || "Nu am putut încărca fotografia."}</span>
                      {item.retryable !== false ? (
                        <button
                          type="button"
                          className={styles.retryBtn}
                          onClick={() => queue.retry(item.id)}
                          aria-label={`Reîncearcă fotografia ${position}`}
                        >
                          Reîncearcă
                        </button>
                      ) : null}
                    </div>
                  ) : busy && item.error ? (
                    <p className={styles.note}>{item.error}</p>
                  ) : item.status === "done" && item.source === "local" ? (
                    <p className={styles.doneNote}>✓ Fotografie încărcată</p>
                  ) : null}

                  {renderItemExtra ? renderItemExtra(item, index) : null}

                  <div className={styles.toolbar}>
                    <button
                      type="button"
                      onClick={() => queue.move(item.id, -1)}
                      disabled={index === 0}
                      aria-label={`Mută fotografia ${position} mai în față`}
                      title="Mută în față"
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      onClick={() => queue.move(item.id, 1)}
                      disabled={index === items.length - 1}
                      aria-label={`Mută fotografia ${position} mai în spate`}
                      title="Mută în spate"
                    >
                      ›
                    </button>
                    {index !== 0 ? (
                      <button
                        type="button"
                        className={styles.mainBtn}
                        onClick={() => queue.makeMain(item.id)}
                        aria-label={`Fă fotografia ${position} principală`}
                        title="Fă fotografia principală"
                      >
                        ★<span className={styles.mainText}> Principală</span>
                      </button>
                    ) : (
                      <span className={styles.spacer} />
                    )}
                    <button
                      type="button"
                      className={styles.removeBtn}
                      onClick={() => queue.remove(item.id)}
                      disabled={!canRemove}
                      aria-label={busy ? `Anulează fotografia ${position}` : `Șterge fotografia ${position}`}
                      title={canRemove ? (busy ? "Anulează" : "Șterge") : "Produsul trebuie să aibă cel puțin o fotografie"}
                    >
                      ×
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className={styles.hint}>Prima fotografie este cea principală: apare pe card și în căutări.</p>
        </>
      ) : null}

      {zoomIndex !== null && items[zoomIndex] ? (
        <Lightbox
          items={items}
          index={zoomIndex}
          resolveUrl={resolveUrl}
          zIndex={lightboxZIndex}
          onClose={() => setZoomIndex(null)}
          onNavigate={(delta) => setZoomIndex((current) => Math.max(0, Math.min(items.length - 1, (current ?? 0) + delta)))}
        />
      ) : null}
    </div>
  );
}
