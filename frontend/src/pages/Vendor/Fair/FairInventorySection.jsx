// src/pages/Vendor/Fair/FairInventorySection.jsx
//
// „Inventarul meu pentru târg” - pentru înscrierile APPROVED.
// Vendorul adaugă produsele (cu variantă), le trimite (stocul online se
// rezervă la trimitere). Etichetele cu cod de bare le generează, imprimă și
// aplică Artfest la recepție (Admin -> Târg -> Etichete); vendorul nu are acțiuni
// pentru etichete. Codul, prețul și cantitățile vin exclusiv de la server.
// După anularea participării (CANCELLED) inventarul rămâne vizibil, DOAR
// pentru citire: situația fiecărui produs și starea rezervării online.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  BadgeCheck,
  Camera,
  FileText,
  LifeBuoy,
  ListChecks,
  Package,
  Pencil,
  Plus,
  Send,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../../../lib/api";
import { canRetryImageUpload, prepareAndUploadImage } from "../../../lib/productImages/prepareAndUploadImage.js";
import { PRODUCT_IMAGE_ACCEPT } from "../../../lib/productImages/productImageRules.js";
import { inventoryErrorMessage } from "./fairInventoryErrors.js";
import { accessoriesListText, formatLeiPlain } from "./fairAccessories.js";
import { centsToPriceInput, newClientRequestId, validateManualItem } from "./fairManualItem.js";
import {
  INVENTORY_API,
  INVENTORY_STATUS_LABEL,
  INVENTORY_STATUS_TONE,
  formatDateTime,
  formatPrice,
} from "./fairInventory.js";
import { SITUATION_LABEL, SITUATION_TONE, onlineStateText } from "./fairReturns.js";
import {
  buildAdjustBody,
  itemQuantities,
  onlineEffectText,
  qtyChangeText,
  validateAdjustQty,
} from "./fairInventoryQuantity.js";
import styles from "./FairInventory.module.css";
import { DeliveryNoteModal, DeliveryNotesHistory } from "./FairDeliveryNotes.jsx";

const EMPTY_FORM = {
  productId: "",
  selectedOptions: {},
  declaredQty: "1",
  isFragile: false,
  isUnique: false,
  isLimitedEdition: false,
  canBeRemade: false,
  handlingInstructions: "",
  vendorNotes: "",
};

// mesaj clar în română; fără răspuns / 5xx fără mesaj = rezultat necunoscut, reîncercare sigură
function errorMessage(err, fallback, action = "action") {
  return inventoryErrorMessage(err, fallback, { action });
}

/* ===================== Mesajele de rezervare online ===================== */

function OnlineReservation({ item }) {
  const { online } = item;

  if (online.state === "released" || online.state === "restored") return <p className={styles.hint}>{onlineStateText(online)}</p>;

  if (online.forcedUnavailable) {
    return (
      <p className={styles.reserved}>
        Produsul este rezervat pentru Târgul Artfest și nu poate fi cumpărat online momentan.
      </p>
    );
  }

  if (online.mode === "TRANSFERRED") {
    return (
      <p className={styles.reserved}>
        <strong>{online.reservedQty} bucăți rezervate pentru Târgul Artfest</strong>
        {online.onlineAvailableQty !== null && <span> · Stoc online disponibil: {online.onlineAvailableQty}</span>}
      </p>
    );
  }

  if (item.status !== "DRAFT") return null;

  // înainte de trimitere: ce se va întâmpla cu stocul online
  if (item.isUnique) {
    return (
      <p className={styles.hint}>La trimitere, produsul devine indisponibil online cât timp este la târg.</p>
    );
  }
  if (online.productAvailability === "READY" && online.onlineAvailableQty !== null) {
    const short = online.onlineAvailableQty < item.declaredQty;
    return (
      <p className={short ? styles.warning : styles.hint}>
        La trimitere se rezervă {item.declaredQty} bucăți din stocul online (disponibil acum: {online.onlineAvailableQty}).
        {short && " Mărește stocul produsului sau scade cantitatea."}
      </p>
    );
  }
  return null;
}

// după anulare: unde e fiecare bucată și ce s-a întâmplat cu stocul online
function PhysicalState({ item }) {
  const p = item.physical || {};
  const parts = [];
  if (p.availableQty > 0) parts.push(`La Artfest: ${p.availableQty}`);
  if (p.rejectedPendingReturnQty > 0) parts.push(`Refuzate, de returnat: ${p.rejectedPendingReturnQty}`);
  if (p.damagedPendingReturnQty > 0) parts.push(`Deteriorate, de returnat: ${p.damagedPendingReturnQty}`);
  if (p.returnInProgressQty > 0) parts.push(`În retur către tine: ${p.returnInProgressQty}`);
  if (p.returnedQty > 0) parts.push(`Returnate: ${p.returnedQty}`);
  return (
    <>
      {parts.length > 0 && <p className={styles.muted}>{parts.join(" · ")}</p>}
      <p className={item.online?.state === "reserved" ? styles.reserved : styles.hint}>{onlineStateText(item.online)}</p>
    </>
  );
}

// rezultatul recepției Artfest - doar citire pentru vendor
function ReceptionResult({ reception }) {
  if (!reception) return null;
  const photos = [...reception.rejections, ...reception.damages].flatMap((r) => r.photoUrls || []);

  return (
    <div className={styles.reception}>
      <dl className={styles.receptionStats}>
        <div>
          <dt>Declarat</dt>
          <dd>{reception.declaredQty}</dd>
        </div>
        <div>
          <dt>Primit</dt>
          <dd>{reception.receivedQty}</dd>
        </div>
        {reception.notSentQty > 0 && (
          <div>
            <dt>Netrimis</dt>
            <dd>{reception.notSentQty}</dd>
          </div>
        )}
        <div>
          <dt>Refuzat</dt>
          <dd>{reception.rejectedQty}</dd>
        </div>
        <div>
          <dt>Deteriorat</dt>
          <dd>{reception.damagedQty}</dd>
        </div>
        {reception.difference !== 0 && (
          <div>
            <dt>Diferență</dt>
            <dd>{reception.difference > 0 ? `+${reception.difference}` : reception.difference}</dd>
          </div>
        )}
      </dl>
      <ul className={styles.receptionMessages}>
        {reception.messages.map((message) => (
          <li key={message}>{message}</li>
        ))}
      </ul>
      {reception.corrections?.length > 0 && (
        <>
          <p className={styles.muted}>Corecții făcute de Artfest după recepție:</p>
          <ul className={styles.receptionMessages}>
            {reception.corrections.map((c, i) => (
              <li key={`${c.at}-${i}`}>
                {c.reasonLabel}: {c.quantity} buc. ({formatDateTime(c.at)})
              </li>
            ))}
          </ul>
        </>
      )}
      {photos.length > 0 && (
        <div className={styles.receptionPhotos}>
          {photos.map((url) => (
            <a key={url} href={url} target="_blank" rel="noreferrer">
              <img src={url} alt="Fotografie de la recepție" />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

// etichetele sunt ale Artfest; vendorul vede doar dacă prețul de târg trebuie actualizat
function PriceSyncState({ item }) {
  if (!item.priceOutOfSync) return null;
  return (
    <p className={styles.warning}>
      <AlertTriangle size={14} aria-hidden="true" /> Prețul s-a schimbat pe Artfest ({formatPrice(item.currentPriceCents)}).
      {item.canSyncPrice ? " Actualizează prețul pentru târg." : ""}
    </p>
  );
}

function LabelingByArtfest() {
  return (
    <aside className={styles.labelingNote} aria-labelledby="fair-labeling-title">
      <BadgeCheck className={styles.labelingIcon} size={22} aria-hidden="true" />
      <div>
        <h3 id="fair-labeling-title">Etichetarea produselor este asigurată de Artfest.</h3>
        <p>
          Nu trebuie să imprimi sau să aplici etichete cu coduri de bare. Echipa Artfest se ocupă de generarea și
          aplicarea acestora la recepția produselor.
        </p>
        <p>
          Tu trebuie doar să înregistrezi produsele și cantitățile participante. După confirmarea unei vânzări, stocul
          târgului se actualizează automat, iar tu poți urmări produsele vândute și cantitățile rămase.
        </p>
      </div>
    </aside>
  );
}

/* ===================== Alegerea sursei (din magazin / manual) ===================== */

function SourceSwitch({ source, onChange, disabled }) {
  return (
    <div className={styles.sourceSwitch} role="radiogroup" aria-label="Tipul produsului">
      {[
        { key: "catalog", label: "Din magazin" },
        { key: "manual", label: "Produs manual" },
      ].map((opt) => (
        <button
          key={opt.key}
          type="button"
          role="radio"
          aria-checked={source === opt.key}
          className={`${styles.sourceOption} ${source === opt.key ? styles.sourceOptionActive : ""}`}
          onClick={() => onChange(opt.key)}
          disabled={disabled}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/* ===================== Modal produs manual (adăugare / editare) ===================== */

function ManualItemModal({ mode, item, onClose, onSaved, onSourceChange }) {
  const [form, setForm] = useState(() => ({
    title: item?.title || "",
    declaredQty: item ? String(item.declaredQty) : "1",
    priceRon: item ? centsToPriceInput(item.priceCents) : "",
  }));
  // fotografia: cea salvată (url), una nouă aleasă (file + preview) sau ștearsă.
  // O fotografie nouă se optimizează în browser și se încarcă IMEDIAT după alegere
  // (status uploading -> done | error); url = doar adresa definitivă de pe server.
  const [photo, setPhoto] = useState(() => ({
    url: item?.imageUrl || null,
    file: null,
    preview: null,
    status: "idle",
    error: "",
    retryable: false,
  }));
  const [fieldErrors, setFieldErrors] = useState({});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const fileInputRef = useRef(null);
  // același id la reîncercări => serverul nu creează a doua linie
  const clientRequestIdRef = useRef(newClientRequestId());
  // uploadul în curs: anulat la înlocuire / ștergere / închidere; rezultatele vechi se ignoră
  const uploadRef = useRef({ token: 0, controller: null });

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !saving && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  useEffect(() => () => photo.preview && URL.revokeObjectURL(photo.preview), [photo.preview]);
  useEffect(() => () => uploadRef.current.controller?.abort(), []);

  function update(field, value) {
    setForm((prev) => ({ ...prev, [field]: value }));
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: "" } : prev));
  }

  // același pipeline ca fotografiile de produs: optimizare în browser (2400 px, HEIC),
  // upload cu reîncercări automate doar pentru erorile trecătoare (503 + Retry-After)
  async function startUpload(file) {
    uploadRef.current.controller?.abort();
    const controller = new AbortController();
    const token = uploadRef.current.token + 1;
    uploadRef.current = { token, controller };
    const current = () => uploadRef.current.token === token;

    setPhoto((prev) => ({ ...prev, url: null, status: "uploading", stage: "optimizing", error: "", retryable: false }));
    try {
      const url = await prepareAndUploadImage(file, {
        signal: controller.signal,
        onStage: (stage) => current() && setPhoto((prev) => ({ ...prev, stage })),
      });
      if (!current()) return;
      setPhoto((prev) => ({ ...prev, url, status: "done", stage: null }));
    } catch (err) {
      if (!current() || err?.kind === "aborted") return;
      setPhoto((prev) => ({
        ...prev,
        url: null,
        status: "error",
        stage: null,
        error: err?.message || "Nu am putut încărca fotografia.",
        retryable: canRetryImageUpload(err),
      }));
    } finally {
      if (current()) uploadRef.current.controller = null;
    }
  }

  function choosePhoto(event) {
    const file = event.target.files?.[0] || null;
    event.target.value = "";
    if (!file) return;
    setFieldErrors((prev) => ({ ...prev, imageUrl: "" }));
    setError("");
    setPhoto({ url: null, file, preview: URL.createObjectURL(file), status: "uploading", error: "", retryable: false });
    startUpload(file);
  }

  function retryPhoto() {
    if (photo.file && photo.status === "error" && photo.retryable) startUpload(photo.file);
  }

  function removePhoto() {
    uploadRef.current.controller?.abort();
    uploadRef.current = { token: uploadRef.current.token + 1, controller: null };
    setPhoto({ url: null, file: null, preview: null, status: "idle", error: "", retryable: false });
  }

  // la editare: fotografia salvată deja (adresa ei rămâne neatinsă cât timp nu salvezi altceva)
  const savedPhotoUrl = mode === "edit" ? item?.imageUrl || null : null;

  // înlocuire eșuată / în curs: renunțăm la fotografia nouă și revenim EXACT la cea salvată
  function keepPreviousPhoto() {
    uploadRef.current.controller?.abort();
    uploadRef.current = { token: uploadRef.current.token + 1, controller: null };
    setPhoto({ url: savedPhotoUrl, file: null, preview: null, status: "idle", error: "", retryable: false });
    setError("");
  }

  const photoBusy = photo.status === "uploading";
  const canKeepPrevious = Boolean(savedPhotoUrl) && (photo.status === "error" || photo.status === "uploading");

  async function onSubmit(event) {
    event.preventDefault();
    if (saving) return;
    setError("");
    const errors = validateManualItem(form);
    if (Object.keys(errors).length) {
      setFieldErrors(errors);
      return;
    }

    // nu salvăm un produs care „pretinde” o fotografie neîncărcată
    if (photoBusy) {
      setError("Așteaptă să se termine încărcarea fotografiei.");
      return;
    }
    if (photo.status === "error") {
      setError(
        savedPhotoUrl
          ? "Fotografia nouă nu s-a încărcat. Apasă „Reîncearcă” sau „Păstrează fotografia anterioară”, apoi salvează."
          : "Fotografia nu s-a încărcat. Apasă „Reîncearcă” sau șterge fotografia, apoi salvează."
      );
      return;
    }

    setSaving(true);
    try {
      // doar adresa definitivă de pe server (niciodată blob: de previzualizare)
      const imageUrl = photo.url;

      const body = {
        title: form.title.trim(),
        declaredQty: Number(form.declaredQty),
        priceRon: form.priceRon.trim(),
      };

      if (mode === "add") {
        await api(`${INVENTORY_API}/manual`, {
          method: "POST",
          body: { ...body, imageUrl: imageUrl || null, clientRequestId: clientRequestIdRef.current },
        });
      } else {
        // fotografia se trimite doar dacă s-a schimbat (nouă sau ștearsă)
        const photoChanged = (imageUrl || null) !== (item.imageUrl || null);
        await api(`${INVENTORY_API}/${encodeURIComponent(item.id)}`, {
          method: "PATCH",
          body: { ...body, ...(photoChanged ? { imageUrl: imageUrl || null } : {}) },
        });
      }
      onSaved();
    } catch (err) {
      setFieldErrors(err?.data?.fields || {});
      setError(errorMessage(err, "Nu am putut salva produsul.", "save"));
    } finally {
      setSaving(false);
    }
  }

  const previewSrc = photo.preview || photo.url;

  return (
    <div className={styles.backdrop} onClick={() => !saving && onClose()} role="presentation">
      <form
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label={mode === "add" ? "Adaugă produs manual" : "Editează produsul"}
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
        noValidate
      >
        <div className={styles.modalHead}>
          <h3>{mode === "add" ? "Adaugă produs în inventar" : "Editează produsul"}</h3>
          <button type="button" className={styles.iconBtn} onClick={onClose} aria-label="Închide" disabled={saving}>
            <X size={18} />
          </button>
        </div>

        <div className={styles.modalBody}>
          {mode === "add" && <SourceSwitch source="manual" onChange={onSourceChange} disabled={saving} />}
          {mode === "add" && (
            <p className={styles.hint}>
              Pentru produsele care nu sunt în magazinul tău online. Produsul apare doar în inventarul târgului și nu
              se publică în magazin.
            </p>
          )}

          <label className={styles.field}>
            <span className={styles.label}>Denumire produs</span>
            <input
              className={styles.input}
              value={form.title}
              maxLength={200}
              autoComplete="off"
              enterKeyHint="next"
              onChange={(e) => update("title", e.target.value)}
              aria-invalid={fieldErrors.title ? "true" : undefined}
            />
            {fieldErrors.title && <span className={styles.fieldError}>{fieldErrors.title}</span>}
          </label>

          <div className={styles.fieldRow}>
            <label className={styles.field}>
              <span className={styles.label}>Cantitate</span>
              <input
                className={styles.input}
                type="number"
                inputMode="numeric"
                min={1}
                max={1000}
                step={1}
                value={form.declaredQty}
                onChange={(e) => update("declaredQty", e.target.value)}
                aria-invalid={fieldErrors.declaredQty ? "true" : undefined}
              />
              {fieldErrors.declaredQty && <span className={styles.fieldError}>{fieldErrors.declaredQty}</span>}
            </label>

            <label className={styles.field}>
              <span className={styles.label}>Preț unitar (lei)</span>
              <input
                className={styles.input}
                type="text"
                inputMode="decimal"
                placeholder="ex. 45,50"
                value={form.priceRon}
                onChange={(e) => update("priceRon", e.target.value)}
                aria-invalid={fieldErrors.priceRon ? "true" : undefined}
              />
              {fieldErrors.priceRon && <span className={styles.fieldError}>{fieldErrors.priceRon}</span>}
            </label>
          </div>

          <div className={styles.field}>
            <span className={styles.label}>Fotografie (opțional)</span>
            <input
              ref={fileInputRef}
              type="file"
              accept={PRODUCT_IMAGE_ACCEPT}
              className={styles.visuallyHidden}
              onChange={choosePhoto}
              tabIndex={-1}
              aria-hidden="true"
            />
            {previewSrc ? (
              <div className={styles.photoPreview}>
                <img src={previewSrc} alt="Previzualizare fotografie produs" />
                <div className={styles.photoActions}>
                  <button type="button" className={styles.btnSmall} onClick={() => fileInputRef.current?.click()} disabled={saving}>
                    <Camera size={14} aria-hidden="true" /> Înlocuiește
                  </button>
                  <button
                    type="button"
                    className={`${styles.btnSmall} ${styles.btnDanger}`}
                    onClick={removePhoto}
                    disabled={saving}
                  >
                    <Trash2 size={14} aria-hidden="true" /> Șterge
                  </button>
                </div>
              </div>
            ) : (
              <button type="button" className={styles.photoDrop} onClick={() => fileInputRef.current?.click()} disabled={saving}>
                <Camera size={22} aria-hidden="true" />
                <span>Adaugă o fotografie</span>
                <small>Din galerie sau direct cu camera telefonului</small>
              </button>
            )}
            {photo.status === "uploading" && (
              <span className={styles.hint} role="status">
                {photo.stage === "uploading" ? "Se încarcă fotografia…" : "Se pregătește fotografia…"}
              </span>
            )}
            {canKeepPrevious && (
              <div>
                <button type="button" className={styles.btnSmall} onClick={keepPreviousPhoto} disabled={saving}>
                  Păstrează fotografia anterioară
                </button>
              </div>
            )}
            {photo.status === "error" && (
              <div className={styles.fieldError} role="alert">
                {photo.error}
                {photo.retryable && (
                  <>
                    {" "}
                    <button type="button" className={styles.btnSmall} onClick={retryPhoto} disabled={saving}>
                      Reîncearcă
                    </button>
                  </>
                )}
              </div>
            )}
            {fieldErrors.imageUrl && <span className={styles.fieldError}>{fieldErrors.imageUrl}</span>}
          </div>

          {error && (
            <div className={styles.errorBox} role="alert">
              {error}
            </div>
          )}
        </div>

        <div className={styles.modalFoot}>
          <button type="button" className={styles.btnGhost} onClick={onClose} disabled={saving}>
            Renunță
          </button>
          <button type="submit" className={styles.btn} disabled={saving || photoBusy}>
            {saving ? "Se salvează…" : photoBusy ? "Se încarcă fotografia…" : mode === "add" ? "Adaugă în inventar" : "Salvează"}
          </button>
        </div>
      </form>
    </div>
  );
}

/* ===================== Modal adăugare / editare ===================== */

function ItemModal({ mode, item, products, onClose, onSaved, onSourceChange }) {
  const [form, setForm] = useState(() =>
    item
      ? {
          ...EMPTY_FORM,
          productId: item.productId,
          declaredQty: String(item.declaredQty),
          isFragile: item.isFragile,
          isUnique: item.isUnique,
          isLimitedEdition: item.isLimitedEdition,
          canBeRemade: item.canBeRemade,
          handlingInstructions: item.handlingInstructions || "",
          vendorNotes: item.vendorNotes || "",
        }
      : EMPTY_FORM
  );
  const [query, setQuery] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const product = useMemo(() => products?.find((p) => p.id === form.productId) || null, [products, form.productId]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = products || [];
    return q ? list.filter((p) => p.title.toLowerCase().includes(q)) : list;
  }, [products, query]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function update(field, value) {
    setForm((prev) => ({ ...prev, [field]: value }));
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: "" } : prev));
  }

  function chooseProduct(next) {
    setForm((prev) => ({
      ...prev,
      productId: next.id,
      selectedOptions: {},
      isLimitedEdition: next.isLimitedEdition,
    }));
    setFieldErrors({});
  }

  function setUnique(checked) {
    setForm((prev) => ({
      ...prev,
      isUnique: checked,
      declaredQty: checked ? "1" : prev.declaredQty,
      canBeRemade: checked ? false : prev.canBeRemade,
    }));
  }

  async function onSubmit(event) {
    event.preventDefault();
    if (saving) return;
    setError("");

    const body = {
      declaredQty: Number(form.declaredQty),
      isFragile: form.isFragile,
      isUnique: form.isUnique,
      isLimitedEdition: form.isLimitedEdition,
      canBeRemade: form.canBeRemade,
      handlingInstructions: form.handlingInstructions,
      vendorNotes: form.vendorNotes,
    };

    setSaving(true);
    try {
      if (mode === "add") {
        if (!form.productId) {
          setFieldErrors({ productId: "Alege produsul." });
          return;
        }
        await api(INVENTORY_API, {
          method: "POST",
          body: { ...body, productId: form.productId, selectedOptions: form.selectedOptions },
        });
      } else {
        await api(`${INVENTORY_API}/${encodeURIComponent(item.id)}`, { method: "PATCH", body });
      }
      onSaved();
    } catch (err) {
      setFieldErrors(err?.data?.fields || {});
      setError(errorMessage(err, "Nu am putut salva produsul.", "save"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.backdrop} onClick={onClose} role="presentation">
      <form
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label={mode === "add" ? "Adaugă produs în inventar" : "Editează produsul"}
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
        noValidate
      >
        <div className={styles.modalHead}>
          <h3>{mode === "add" ? "Adaugă produs în inventar" : "Editează produsul"}</h3>
          <button type="button" className={styles.iconBtn} onClick={onClose} aria-label="Închide">
            <X size={18} />
          </button>
        </div>

        <div className={styles.modalBody}>
          {mode === "add" && onSourceChange && <SourceSwitch source="catalog" onChange={onSourceChange} disabled={saving} />}
          {mode === "add" ? (
            <div className={styles.field}>
              <span className={styles.label}>Produs</span>
              {products === null ? (
                <p className={styles.muted}>Se încarcă produsele…</p>
              ) : products.length === 0 ? (
                <p className={styles.muted}>
                  Nu ai produse eligibile. Produsele trebuie să fie active, vizibile, aprobate, cu preț și să nu fie doar
                  la cerere de ofertă.
                </p>
              ) : (
                <>
                  <input
                    className={styles.input}
                    placeholder="Caută după nume"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <ul className={styles.productList} role="listbox" aria-label="Produse eligibile">
                    {filtered.map((p) => (
                      <li key={p.id}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={form.productId === p.id}
                          className={`${styles.productOption} ${form.productId === p.id ? styles.productOptionActive : ""}`}
                          onClick={() => chooseProduct(p)}
                        >
                          {p.imageUrl ? <img src={p.imageUrl} alt="" /> : <span className={styles.thumbEmpty} />}
                          <span className={styles.productOptionText}>
                            <strong>{p.title}</strong>
                            <small>
                              {formatPrice(p.priceCents)}
                              {p.availability === "READY" && p.readyQty !== null ? ` · stoc online: ${p.readyQty}` : ""}
                            </small>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {fieldErrors.productId && <span className={styles.fieldError}>{fieldErrors.productId}</span>}
            </div>
          ) : (
            <div className={styles.readonlyProduct}>
              <strong>{item.title}</strong>
              {item.variantLabel && <span>{item.variantLabel}</span>}
              <span>{formatPrice(item.priceCents)}</span>
            </div>
          )}

          {mode === "add" &&
            product?.options.map((option) => (
              <label key={option.key} className={styles.field}>
                <span className={styles.label}>
                  {option.label}
                  {option.required ? "" : " (opțional)"}
                </span>
                <select
                  className={styles.input}
                  value={form.selectedOptions[option.key] || ""}
                  onChange={(e) =>
                    update("selectedOptions", { ...form.selectedOptions, [option.key]: e.target.value })
                  }
                  aria-invalid={fieldErrors[option.key] ? "true" : undefined}
                >
                  <option value="">Alege</option>
                  {option.choices.map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
                </select>
                {fieldErrors[option.key] && <span className={styles.fieldError}>{fieldErrors[option.key]}</span>}
              </label>
            ))}

          <label className={styles.field}>
            <span className={styles.label}>Cantitate trimisă / adusă la târg</span>
            <input
              className={styles.input}
              type="number"
              inputMode="numeric"
              min={1}
              max={1000}
              step={1}
              value={form.declaredQty}
              disabled={form.isUnique}
              onChange={(e) => update("declaredQty", e.target.value)}
              aria-invalid={fieldErrors.declaredQty ? "true" : undefined}
            />
            {fieldErrors.declaredQty && <span className={styles.fieldError}>{fieldErrors.declaredQty}</span>}
          </label>

          <fieldset className={styles.flags}>
            <legend className={styles.label}>Despre produs</legend>
            <label>
              <input type="checkbox" checked={form.isFragile} onChange={(e) => update("isFragile", e.target.checked)} />
              Fragil
            </label>
            <label>
              <input type="checkbox" checked={form.isUnique} onChange={(e) => setUnique(e.target.checked)} />
              Unicat (o singură bucată)
            </label>
            <label>
              <input
                type="checkbox"
                checked={form.isLimitedEdition}
                onChange={(e) => update("isLimitedEdition", e.target.checked)}
              />
              Serie limitată
            </label>
            <label>
              <input
                type="checkbox"
                checked={form.canBeRemade}
                disabled={form.isUnique}
                onChange={(e) => update("canBeRemade", e.target.checked)}
              />
              Poate fi refăcut
            </label>
            {(fieldErrors.canBeRemade || fieldErrors.isUnique) && (
              <span className={styles.fieldError}>{fieldErrors.canBeRemade || fieldErrors.isUnique}</span>
            )}
          </fieldset>

          <label className={styles.field}>
            <span className={styles.label}>Instrucțiuni de manipulare (opțional)</span>
            <textarea
              className={styles.input}
              rows={2}
              maxLength={2000}
              value={form.handlingInstructions}
              onChange={(e) => update("handlingInstructions", e.target.value)}
            />
          </label>

          <label className={styles.field}>
            <span className={styles.label}>Observații pentru echipa Artfest (opțional)</span>
            <textarea
              className={styles.input}
              rows={2}
              maxLength={2000}
              value={form.vendorNotes}
              onChange={(e) => update("vendorNotes", e.target.value)}
            />
          </label>

          {error && (
            <div className={styles.errorBox} role="alert">
              {error}
            </div>
          )}
        </div>

        <div className={styles.modalFoot}>
          <button type="button" className={styles.btnGhost} onClick={onClose} disabled={saving}>
            Renunță
          </button>
          <button type="submit" className={styles.btn} disabled={saving}>
            {saving ? "Se salvează…" : mode === "add" ? "Adaugă în inventar" : "Salvează"}
          </button>
        </div>
      </form>
    </div>
  );
}

/* ===================== Modifică inventarul: cantități ===================== */

// cantitatea declarată / pe avize / recepționată / disponibilă pentru aviz
function QuantityFacts({ item }) {
  const q = itemQuantities(item);
  return (
    <dl className={styles.qtyFacts}>
      <div>
        <dt>Declarat</dt>
        <dd>{q.declaredQty}</dd>
      </div>
      <div>
        <dt>Pe avize</dt>
        <dd>{q.issuedQty}</dd>
      </div>
      <div>
        <dt>Recepționat</dt>
        <dd>{q.receivedQty}</dd>
      </div>
      <div>
        <dt>De avizat</dt>
        <dd>{q.availableForNoteQty}</dd>
      </div>
    </dl>
  );
}

// corecția cantității unei linii trimise, nerecepționate (în termen)
function AdjustQtyModal({ item, onClose, onSaved, onStale }) {
  const q = itemQuantities(item);
  const [value, setValue] = useState(String(q.declaredQty));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !saving && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  const parsed = Number(String(value).trim());
  const effect = Number.isInteger(parsed) && parsed !== q.declaredQty ? onlineEffectText(item, parsed) : "";

  async function onSubmit(event) {
    event.preventDefault();
    if (saving) return;
    const check = validateAdjustQty(value, item);
    if (!check.ok) {
      setError(check.message);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const res = await api(`${INVENTORY_API}/${encodeURIComponent(item.id)}/quantity`, {
        method: "POST",
        body: buildAdjustBody(item, check.qty),
      });
      onSaved(res);
    } catch (err) {
      setError(err?.data?.fields?.declaredQty || errorMessage(err, "Nu am putut modifica cantitatea."));
      // 409: datele s-au schimbat (alt tab, aviz nou, recepție) => cantitățile afișate se reîncarcă
      if (err?.status === 409) onStale?.();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.backdrop} onClick={() => !saving && onClose()} role="presentation">
      <form
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="Modifică cantitatea"
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
        noValidate
      >
        <div className={styles.modalHead}>
          <h3>Modifică cantitatea</h3>
          <button type="button" className={styles.iconBtn} onClick={onClose} aria-label="Închide" disabled={saving}>
            <X size={18} />
          </button>
        </div>
        <div className={styles.modalBody}>
          <div className={styles.readonlyProduct}>
            <strong>{item.title}</strong>
            {item.variantLabel && <span>{item.variantLabel}</span>}
            <span>
              {formatPrice(item.priceCents)} · cod {item.barcodeDisplay}
            </span>
          </div>
          <QuantityFacts item={item} />
          <label className={styles.field}>
            <span className={styles.label}>Cantitatea nouă trimisă la târg</span>
            <input
              className={styles.input}
              type="number"
              inputMode="numeric"
              min={q.minAdjustQty}
              max={q.maxQty}
              step={1}
              value={value}
              autoFocus
              onChange={(e) => {
                setValue(e.target.value);
                setError("");
              }}
              aria-invalid={error ? "true" : undefined}
            />
            {q.issuedQty > 0 && (
              <span className={styles.hint}>Minimum {q.minAdjustQty}: bucățile deja trecute pe avize emise.</span>
            )}
          </label>
          {effect && <p className={styles.hint}>{effect}</p>}
          <p className={styles.hint}>
            Prețul, codul produsului și avizele deja emise nu se schimbă. Avizele noi vor folosi cantitatea actualizată.
          </p>
          {error && (
            <div className={styles.errorBox} role="alert">
              {error}
            </div>
          )}
        </div>
        <div className={styles.modalFoot}>
          <button type="button" className={styles.btnGhost} onClick={onClose} disabled={saving}>
            Renunță
          </button>
          <button type="submit" className={styles.btn} disabled={saving}>
            {saving ? "Se salvează…" : "Salvează cantitatea"}
          </button>
        </div>
      </form>
    </div>
  );
}

// „Modifică inventarul”: toate liniile, cu ce se poate face pentru fiecare
function InventoryOverviewModal({ items, canAdd, onClose, onAdd, onEdit, onAdjust }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className={styles.backdrop} onClick={onClose} role="presentation">
      <div
        className={`${styles.modal} ${styles.modalWide}`}
        role="dialog"
        aria-modal="true"
        aria-label="Modifică inventarul"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.modalHead}>
          <h3>Modifică inventarul</h3>
          <button type="button" className={styles.iconBtn} onClick={onClose} aria-label="Închide">
            <X size={18} />
          </button>
        </div>
        <div className={styles.modalBody}>
          <p className={styles.hint}>
            Produsele netrimise se editează normal. La produsele trimise și încă nerecepționate poți corecta cantitatea până la
            termen. După recepție sau după termen, modificările se fac doar cu acordul Artfest.
          </p>
          <ul className={styles.overviewList}>
            {items.map((item) => {
              const qtyChange = item.actions?.qtyChange || { mode: "none" };
              const reasonText = qtyChangeText(qtyChange);
              return (
                <li key={item.id} className={styles.overviewItem}>
                  <div className={styles.itemHead}>
                    <div className={styles.itemTitle}>
                      <strong>{item.title}</strong>
                      {item.variantLabel && <span>{item.variantLabel}</span>}
                    </div>
                    <span className={`${styles.badge} ${styles[`tone_${INVENTORY_STATUS_TONE[item.status] || "muted"}`]}`}>
                      {INVENTORY_STATUS_LABEL[item.status] || item.status}
                    </span>
                  </div>
                  <QuantityFacts item={item} />
                  {reasonText && <p className={styles.hint}>{reasonText}</p>}
                  <div className={styles.itemActions}>
                    {qtyChange.mode === "edit" && item.actions?.canEdit && (
                      <button type="button" className={styles.btnSmall} onClick={() => onEdit(item)}>
                        <Pencil size={14} aria-hidden="true" /> Editează
                      </button>
                    )}
                    {qtyChange.mode === "adjust" && (
                      <button type="button" className={styles.btnSmall} onClick={() => onAdjust(item)}>
                        <Pencil size={14} aria-hidden="true" /> Modifică cantitatea
                      </button>
                    )}
                    {qtyChange.mode === "request" && (
                      <Link className={styles.btnSmall} to="/vendor/support">
                        <LifeBuoy size={14} aria-hidden="true" /> Solicită modificare
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
        <div className={styles.modalFoot}>
          <button type="button" className={styles.btnGhost} onClick={onClose}>
            Închide
          </button>
          {canAdd && (
            <button type="button" className={styles.btn} onClick={onAdd}>
              <Plus size={16} aria-hidden="true" /> Adaugă produs
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/* ===================== Secțiunea ===================== */

export default function FairInventorySection() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [modal, setModal] = useState(null); // { mode: "add" } | { mode: "edit", item }
  const [products, setProducts] = useState(null);
  const [busy, setBusy] = useState("");
  // aviz de însoțire: { replaceNote } (null = aviz nou); doar documente, fără efect pe inventar
  const [noteModal, setNoteModal] = useState(null);
  const [notesRefresh, setNotesRefresh] = useState(0);
  // „Modifică inventarul”: lista de ansamblu și corecția unei cantități (după id: datele vin mereu din listă)
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [adjustId, setAdjustId] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await api(INVENTORY_API);
      setData(res);
      setError("");
    } catch (err) {
      setError(errorMessage(err, "Nu am putut încărca inventarul.", "load"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function openAdd() {
    setModal({ mode: "add", source: "catalog" });
    setNotice("");
    if (products === null) {
      try {
        const res = await api(`${INVENTORY_API}/products`);
        setProducts(Array.isArray(res?.items) ? res.items : []);
      } catch (err) {
        setProducts([]);
        setError(errorMessage(err, "Nu am putut încărca produsele.", "load"));
      }
    }
  }

  async function run(key, fn, successMessage) {
    if (busy) return;
    setBusy(key);
    setError("");
    setNotice("");
    try {
      await fn();
      if (successMessage) setNotice(successMessage);
      await load();
    } catch (err) {
      setError(errorMessage(err, "Acțiunea nu a reușit."));
      if (err?.status === 409) await load();
    } finally {
      setBusy("");
    }
  }

  const remove = (item) => {
    if (!window.confirm(`Elimini „${item.title}” din inventarul pentru târg?`)) return;
    run(`remove:${item.id}`, () => api(`${INVENTORY_API}/${encodeURIComponent(item.id)}`, { method: "DELETE" }));
  };

  const cancelSubmitted = (item) => {
    const ok = window.confirm(
      `Anulezi „${item.title}” din inventarul trimis pentru târg?\n\n` +
        (item.online.forcedUnavailable
          ? "Produsul redevine disponibil online, ca înainte de trimitere."
          : item.online.reservedQty > 0
            ? `Cele ${item.online.reservedQty} bucăți rezervate revin în stocul tău online.`
            : "Stocul tău online nu se schimbă.") +
        "\nLinia nu mai poate fi recuperată; o poți adăuga din nou ca produs nou."
    );
    if (!ok) return;
    run(
      `cancel:${item.id}`,
      () => api(`${INVENTORY_API}/${encodeURIComponent(item.id)}/cancel`, { method: "POST" }),
      "Produsul a fost anulat din inventar, iar rezervarea online a fost eliberată."
    );
  };

  const syncPrice = (item) =>
    run(
      `sync:${item.id}`,
      () => api(`${INVENTORY_API}/${encodeURIComponent(item.id)}/sync-price`, { method: "POST" }),
      "Prețul pentru târg a fost actualizat."
    );

  const submit = () => {
    const ok = window.confirm(
      "Trimiți inventarul pentru târg?\n\n" +
        "• Bucățile trimise la târg se scad din stocul tău online.\n" +
        "• Produsele unicat devin indisponibile online cât timp sunt la târg.\n" +
        "• După trimitere, varianta nu se mai poate modifica. Cantitatea se poate corecta până la termen, cât timp produsul nu a fost recepționat."
    );
    if (!ok) return;
    run("submit", () => api(`${INVENTORY_API}/submit`, { method: "POST" }), "Inventarul a fost trimis.");
  };

  if (loading) {
    return (
      <section className={styles.section}>
        <p className={styles.muted}>Se încarcă inventarul…</p>
      </section>
    );
  }

  if (!data) {
    return (
      <section className={styles.section}>
        <div className={styles.errorBox} role="alert">
          {error || "Nu am putut încărca inventarul."}
        </div>
      </section>
    );
  }

  const items = data.items || [];
  const summary = data.summary || { draftLines: 0, declaredUnits: 0 };
  const deadline = formatDateTime(data.fair?.inventoryDeadlineAt);
  const readOnly = Boolean(data.readOnly);

  return (
    <section className={styles.section} aria-labelledby="fair-inventory-title">
      <div className={styles.head}>
        <div>
          <h2 id="fair-inventory-title" className={styles.title}>
            <Package size={20} aria-hidden="true" /> Inventarul meu pentru târg
          </h2>
          <p className={styles.muted}>
            {readOnly
              ? "Participarea a fost anulată. Inventarul poate fi doar consultat: vezi mai jos unde se află fiecare produs."
              : data.canEdit
                ? deadline
                  ? `Poți adăuga și trimite produse până la ${deadline}.`
                  : "Adaugă produsele pe care le aduci sau le trimiți la târg."
                : "Termenul pentru inventar a trecut. Inventarul poate fi doar consultat."}
          </p>
        </div>
        <div className={styles.headActions}>
          {data.approved && items.length > 0 && (
            <button
              type="button"
              className={styles.btnGhost}
              onClick={() => {
                setNotice("");
                setOverviewOpen(true);
              }}
            >
              <ListChecks size={16} aria-hidden="true" /> Modifică inventarul
            </button>
          )}
          {data.canEdit && (
            <button type="button" className={styles.btnGhost} onClick={openAdd}>
              <Plus size={16} aria-hidden="true" /> Adaugă produs
            </button>
          )}
          {data.approved && items.length > 0 && (
            <button type="button" className={styles.btnGhost} onClick={() => setNoteModal({ replaceNote: null })}>
              <FileText size={16} aria-hidden="true" /> Generează aviz
            </button>
          )}
          {data.canEdit && summary.draftLines > 0 && (
            <button type="button" className={styles.btn} onClick={submit} disabled={Boolean(busy)}>
              <Send size={16} aria-hidden="true" /> {busy === "submit" ? "Se trimite…" : "Trimite inventarul"}
            </button>
          )}
        </div>
      </div>

      {items.length > 0 && (
        <p className={styles.summary}>
          {items.length} produse · {summary.declaredUnits} bucăți
          {summary.draftLines > 0 ? ` · ${summary.draftLines} netrimise` : ""}
        </p>
      )}
      {!readOnly && <LabelingByArtfest />}

      {notice && (
        <div className={styles.successBox} role="status">
          {notice}
        </div>
      )}
      {error && (
        <div className={styles.errorBox} role="alert">
          {error}
        </div>
      )}

      {items.length === 0 ? (
        <p className={styles.empty}>
          {readOnly
            ? "Nu ai produse în inventarul pentru târg."
            : "Nu ai adăugat încă produse. Adaugă produsele aduse sau trimise la târg, din magazinul tău sau manual."}
        </p>
      ) : (
        <ul className={styles.list}>
          {items.map((item) => (
            <li key={item.id} className={styles.item}>
              {item.imageUrl ? (
                <img className={styles.thumb} src={item.imageUrl} alt="" />
              ) : (
                <span className={`${styles.thumb} ${styles.thumbEmpty}`} />
              )}

              <div className={styles.itemBody}>
                <div className={styles.itemHead}>
                  <div className={styles.itemTitle}>
                    <strong>{item.title}</strong>
                    {item.variantLabel && <span>{item.variantLabel}</span>}
                    {item.isManual && <span className={styles.manualTag}>Adăugat manual</span>}
                  </div>
                  {readOnly || item.situation === "NOT_SENT" ? (
                    <span className={`${styles.badge} ${styles[`tone_${SITUATION_TONE[item.situation] || "muted"}`]}`}>
                      {SITUATION_LABEL[item.situation] || item.situation}
                    </span>
                  ) : (
                    <span className={`${styles.badge} ${styles[`tone_${INVENTORY_STATUS_TONE[item.status] || "muted"}`]}`}>
                      {INVENTORY_STATUS_LABEL[item.status] || item.status}
                    </span>
                  )}
                </div>

                <dl className={styles.meta}>
                  <div>
                    <dt>Preț</dt>
                    <dd>{formatPrice(item.priceCents)}</dd>
                  </div>
                  <div>
                    <dt>Cantitate inițială</dt>
                    <dd>{item.initialQty ?? item.declaredQty}</dd>
                  </div>
                  <div>
                    <dt>Disponibil</dt>
                    <dd>{item.availableQty ?? item.declaredQty}</dd>
                  </div>
                  <div>
                    <dt>Valoare totală</dt>
                    <dd>{formatPrice(item.totalValueCents ?? item.priceCents * item.declaredQty)}</dd>
                  </div>
                  <div>
                    <dt>Cod</dt>
                    <dd className={styles.code}>{item.barcodeDisplay}</dd>
                  </div>
                </dl>

                {(item.isFragile || item.isUnique || item.isLimitedEdition || item.canBeRemade) && (
                  <ul className={styles.chips}>
                    {item.isFragile && <li>Fragil</li>}
                    {item.isUnique && <li>Unicat</li>}
                    {item.isLimitedEdition && <li>Serie limitată</li>}
                    {item.canBeRemade && <li>Poate fi refăcut</li>}
                  </ul>
                )}

                {/* regula pentru vânzările viitoare: prețul declarat e integral al vânzătorului; peste el, adaos Artfest + accesorii */}
                {(item.pricing?.financeRule === "DECLARED_PLUS_MARKUP" || item.pricing?.financeRule === "DISCOUNTED_COMMISSION") && item.pricing.salePriceCents != null && (
                  <div className={styles.hint} role="note">
                    Preț declarat <strong>{formatLeiPlain(item.pricing.vendorPriceCents)}</strong>
                    {item.pricing.financeRule === "DISCOUNTED_COMMISSION" ? " (prețul de vânzare e sub cel propus)" : " (îl primești integral)"} ·{" "}
                    {item.pricing.financeRule === "DISCOUNTED_COMMISSION" ? "comision Artfest 10% după accesorii" : "adaos Artfest"}{" "}
                    {formatLeiPlain(Math.max(0, item.pricing.markupCents ?? 0))}
                    {item.pricing.accessoriesUnitCents > 0 ? ` · ambalare și accesorii ${formatLeiPlain(item.pricing.accessoriesUnitCents)}` : ""} · total client{" "}
                    <strong>{formatLeiPlain(item.pricing.salePriceCents)}</strong> · primești <strong>{formatLeiPlain(item.pricing.vendorNetCents)}</strong> pe bucată.
                    {item.accessories?.unitCents > 0 && (
                      <>
                        {" "}
                        Ambalare și accesorii adăugate de Artfest (pe bucată): {accessoriesListText(item.accessories.items)} = {formatLeiPlain(item.accessories.unitCents)}; se
                        adaugă la prețul pentru client, nu se scad din suma ta.
                      </>
                    )}
                  </div>
                )}

                {!readOnly && item.status !== "DRAFT" && <QuantityFacts item={item} />}
                <ReceptionResult reception={item.reception} />
                {readOnly ? (
                  <PhysicalState item={item} />
                ) : (
                  <>
                    <OnlineReservation item={item} />
                    <PriceSyncState item={item} />
                  </>
                )}

                <div className={styles.itemActions}>
                  {item.canSyncPrice && (
                    <button type="button" className={styles.btnSmall} onClick={() => syncPrice(item)} disabled={Boolean(busy)}>
                      <Tag size={14} aria-hidden="true" /> Actualizează prețul
                    </button>
                  )}
                  {item.actions.canEdit && (
                    <button
                      type="button"
                      className={styles.btnSmall}
                      onClick={() => {
                        setNotice("");
                        setModal({ mode: "edit", item });
                      }}
                      disabled={Boolean(busy)}
                    >
                      <Pencil size={14} aria-hidden="true" /> Editează
                    </button>
                  )}
                  {item.actions.canAdjustQty && (
                    <button
                      type="button"
                      className={styles.btnSmall}
                      onClick={() => {
                        setNotice("");
                        setAdjustId(item.id);
                      }}
                      disabled={Boolean(busy)}
                    >
                      <Pencil size={14} aria-hidden="true" /> Modifică cantitatea
                    </button>
                  )}
                  {!readOnly && item.actions.qtyChange?.mode === "request" && (
                    <Link className={styles.btnSmall} to="/vendor/support" title={qtyChangeText(item.actions.qtyChange)}>
                      <LifeBuoy size={14} aria-hidden="true" /> Solicită modificare
                    </Link>
                  )}
                  {item.actions.canCancel && (
                    <button
                      type="button"
                      className={`${styles.btnSmall} ${styles.btnDanger}`}
                      onClick={() => cancelSubmitted(item)}
                      disabled={Boolean(busy)}
                    >
                      <X size={14} aria-hidden="true" /> Anulează trimiterea
                    </button>
                  )}
                  {item.actions.canRemove && (
                    <button
                      type="button"
                      className={`${styles.btnSmall} ${styles.btnDanger}`}
                      onClick={() => remove(item)}
                      disabled={Boolean(busy)}
                    >
                      <Trash2 size={14} aria-hidden="true" /> Elimină
                    </button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {(data.approved || readOnly) && (
        <DeliveryNotesHistory
          refreshKey={notesRefresh}
          onReplace={data.approved ? (note) => setNoteModal({ replaceNote: note }) : undefined}
        />
      )}

      {noteModal && (
        <DeliveryNoteModal
          replaceNote={noteModal.replaceNote}
          onClose={() => setNoteModal(null)}
          onIssued={() => setNotesRefresh((x) => x + 1)}
        />
      )}

      {overviewOpen && (
        <InventoryOverviewModal
          items={items}
          canAdd={data.canEdit}
          onClose={() => setOverviewOpen(false)}
          onAdd={() => {
            setOverviewOpen(false);
            openAdd();
          }}
          onEdit={(item) => {
            setOverviewOpen(false);
            setModal({ mode: "edit", item });
          }}
          onAdjust={(item) => {
            setOverviewOpen(false);
            setAdjustId(item.id);
          }}
        />
      )}

      {adjustId &&
        (() => {
          const adjustItem = items.find((i) => i.id === adjustId);
          if (!adjustItem) return null;
          return (
            <AdjustQtyModal
              key={adjustItem.id}
              item={adjustItem}
              onClose={() => setAdjustId(null)}
              onStale={load}
              onSaved={(res) => {
                setAdjustId(null);
                setNotice(
                  res?.changed
                    ? `Cantitatea pentru „${adjustItem.title}” a fost actualizată: ${res.fromQty} → ${res.toQty} buc. Avizele noi vor folosi noua cantitate.`
                    : "Cantitatea era deja actualizată."
                );
                load();
              }}
            />
          );
        })()}

      {modal &&
        (() => {
          const onSaved = () => {
            setModal(null);
            setNotice(modal.mode === "add" ? "Produsul a fost adăugat în inventar." : "Modificările au fost salvate.");
            load();
          };
          const onSourceChange = (source) => setModal((prev) => (prev ? { ...prev, source } : prev));
          const manual = modal.mode === "add" ? modal.source === "manual" : Boolean(modal.item?.isManual);
          return manual ? (
            <ManualItemModal
              key={modal.mode === "add" ? "manual-add" : `manual-${modal.item.id}`}
              mode={modal.mode}
              item={modal.item}
              onClose={() => setModal(null)}
              onSaved={onSaved}
              onSourceChange={onSourceChange}
            />
          ) : (
            <ItemModal
              mode={modal.mode}
              item={modal.item}
              products={products}
              onClose={() => setModal(null)}
              onSaved={onSaved}
              onSourceChange={modal.mode === "add" ? onSourceChange : undefined}
            />
          );
        })()}
    </section>
  );
}
