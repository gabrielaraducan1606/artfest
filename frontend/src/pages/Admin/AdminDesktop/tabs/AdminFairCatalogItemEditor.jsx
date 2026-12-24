// src/pages/Admin/AdminDesktop/tabs/AdminFairCatalogItemEditor.jsx
//
// Admin -> Târg Artfest -> Catalog public -> Produse -> „Editează prezentarea”.
// Modifică EXCLUSIV prezentarea din catalogul /cadou (denumire, descriere, galerie ordonată).
// Prețul, stocul, codul AF, vânzătorul, comisionul, vânzările, deconturile și produsul din
// marketplace NU se pot modifica de aici. Fotografiile originale nu se șterg din R2.

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../../lib/api";
import { selectPhotos, selectionMessage } from "../../../../lib/photoSelection.js";
import { PRODUCT_IMAGE_ACCEPT } from "../../../../lib/productImages/productImageRules.js";
import styles from "./AdminFairCatalog.module.css";
import { CATALOG_API, errorText, lei } from "./adminFairCatalog.js";
import { galleryMove, galleryAdd, isAcceptedPhoto } from "./adminFairCatalogGallery.js";

export default function AdminFairCatalogItemEditor({ itemId, upload, onClose, onSaved }) {
  const [item, setItem] = useState(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [images, setImages] = useState([]);
  const [uploads, setUploads] = useState([]); // { key, name, status: "uploading" | "error", message }
  const [err, setErr] = useState(null);
  const [notice, setNotice] = useState(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const fingerprints = useRef(new Set());

  const apply = (it) => {
    setItem(it);
    setTitle(it.custom.title || it.original.title);
    setDescription(it.custom.description || it.original.description);
    setImages(it.current.images);
    setDirty(false);
  };

  useEffect(() => {
    let alive = true;
    api(`${CATALOG_API}/items/${itemId}/presentation`)
      .then((r) => alive && apply(r.item))
      .catch((x) => alive && setErr(errorText(x, "Nu am putut încărca produsul.")));
    return () => {
      alive = false;
    };
  }, [itemId]);

  const max = item?.limits?.photos || 12;
  const originals = item?.original.images || [];
  const unusedOriginals = originals.filter((u) => !images.includes(u));
  const uploading = uploads.filter((u) => u.status === "uploading").length;

  const change = (fn) => {
    fn();
    setDirty(true);
  };

  const addFiles = async (fileList) => {
    setNotice(null);
    const { accepted, rejected, fingerprints: fps } = selectPhotos({
      existingCount: images.length + uploading,
      existingFingerprints: fingerprints.current,
      incoming: fileList,
      max,
      accept: isAcceptedPhoto,
      acceptMessage: "nu este o fotografie acceptată",
    });
    fps.forEach((f) => fingerprints.current.add(f));
    if (rejected.length) setNotice(selectionMessage(rejected));
    // încărcare secvențială (o fotografie odată: memorie redusă pe telefon și pe server)
    for (const file of accepted) {
      const key = `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`;
      setUploads((u) => [...u, { key, name: file.name, status: "uploading" }]);
      try {
        const url = await upload(file);
        setImages((list) => galleryAdd(list, url, max));
        setDirty(true);
        setUploads((u) => u.filter((x) => x.key !== key));
      } catch (x) {
        setUploads((u) => u.map((y) => (y.key === key ? { ...y, status: "error", message: errorText(x, "Nu am putut încărca fotografia.") } : y)));
      }
    }
  };

  const save = async (body) => {
    setSaving(true);
    setErr(null);
    try {
      const r = await api(`${CATALOG_API}/items/${itemId}/presentation`, { method: "PUT", body });
      apply(r.item);
      setNotice(
        body.reset
          ? "Revenit la denumirea, descrierea și fotografiile originale."
          : "Salvat. Produsul apare acum ca „modificat” pentru AI; reanalizarea se face doar la cererea ta."
      );
      onSaved?.();
    } catch (x) {
      setErr(errorText(x, "Nu am putut salva."));
    } finally {
      setSaving(false);
    }
  };

  const preview = useMemo(() => ({ title: title.trim() || item?.original.title || "", description: description.trim(), image: images[0] || null }), [title, description, images, item]);

  const close = () => {
    if (dirty && !window.confirm("Ai modificări nesalvate. Închizi fără să salvezi?")) return;
    onClose();
  };

  return (
    <div className={styles.dialogBackdrop} onClick={close}>
      <section className={styles.dialog} role="dialog" aria-modal="true" aria-label="Editează prezentarea" onClick={(e) => e.stopPropagation()}>
        <div className={styles.dialogHead}>
          <div>
            <h3>Editează prezentarea în catalog</h3>
            <p className={styles.muted}>
              Modificările apar DOAR în catalogul /cadou. Produsul vânzătorului din marketplace, inventarul, prețul, stocul, codul AF, comisionul, vânzările și deconturile nu se
              modifică.
            </p>
          </div>
          <button type="button" className={styles.btn} onClick={close} aria-label="Închide">
            ✕
          </button>
        </div>
        {!item ? (
          err ? <p className={styles.error}>{err}</p> : <p className={styles.muted}>Se încarcă…</p>
        ) : (
          <>
            <p className={styles.muted}>
              <code>{item.code || "—"}</code> · {item.vendorName || "—"} · {lei(item.priceCents)} · {item.availableQty} buc. fizic (needitabile aici)
            </p>
            <label className={styles.field}>
              Denumire în catalog
              <input value={title} maxLength={item.limits.title} onChange={(e) => change(() => setTitle(e.target.value))} placeholder={item.original.title} />
              <small className={styles.muted}>Originală: {item.original.title}</small>
            </label>
            <label className={styles.field}>
              Descriere în catalog
              <textarea rows={6} value={description} maxLength={item.limits.description} onChange={(e) => change(() => setDescription(e.target.value))} placeholder={item.original.description || "Fără descriere originală"} />
              <small className={styles.muted}>
                {description.length}/{item.limits.description} caractere · text simplu
              </small>
            </label>

            <div className={styles.field}>
              <strong>
                Fotografii ({images.length}/{max}) — prima este fotografia principală
              </strong>
              <div className={styles.galleryEdit}>
                {images.map((src, i) => (
                  <figure key={src} className={i === 0 ? styles.galleryMainTile : styles.galleryTile}>
                    <img src={src} alt={`Fotografia ${i + 1}`} loading="lazy" />
                    <figcaption>
                      {i === 0 ? <span className={styles.pillOn}>Principală</span> : null}
                      <span className={styles.muted}>{originals.includes(src) ? "originală" : "adăugată"}</span>
                    </figcaption>
                    <div className={styles.row}>
                      {i > 0 ? (
                        <button type="button" className={styles.btn} title="Fă-o fotografia principală" onClick={() => change(() => setImages((l) => galleryMove(l, i, 0)))}>
                          ★
                        </button>
                      ) : null}
                      <button type="button" className={styles.btn} disabled={i === 0} aria-label="Mută înainte" onClick={() => change(() => setImages((l) => galleryMove(l, i, i - 1)))}>
                        ←
                      </button>
                      <button type="button" className={styles.btn} disabled={i === images.length - 1} aria-label="Mută după" onClick={() => change(() => setImages((l) => galleryMove(l, i, i + 1)))}>
                        →
                      </button>
                      <button
                        type="button"
                        className={styles.btnDanger}
                        title={originals.includes(src) ? "O scoate doar din catalog; fotografia vânzătorului rămâne neatinsă" : "O scoate din catalog"}
                        onClick={() => change(() => setImages((l) => l.filter((u) => u !== src)))}
                      >
                        Scoate
                      </button>
                    </div>
                  </figure>
                ))}
                {uploads.map((u) => (
                  <figure key={u.key} className={styles.galleryTile}>
                    <div className={styles.thumbEmpty}>{u.status === "uploading" ? "Se încarcă…" : "Eroare"}</div>
                    <figcaption className={u.status === "error" ? styles.error : styles.muted}>
                      {u.name}
                      {u.message ? `: ${u.message}` : ""}
                    </figcaption>
                    {u.status === "error" ? (
                      <button type="button" className={styles.btn} onClick={() => setUploads((l) => l.filter((x) => x.key !== u.key))}>
                        Închide
                      </button>
                    ) : null}
                  </figure>
                ))}
              </div>
              <div className={styles.row}>
                <label className={images.length + uploading >= max ? styles.btn : styles.btnPrimary} aria-disabled={images.length + uploading >= max}>
                  Adaugă fotografii
                  <input
                    type="file"
                    accept={PRODUCT_IMAGE_ACCEPT}
                    multiple
                    hidden
                    disabled={images.length + uploading >= max}
                    onChange={(e) => {
                      const files = [...(e.target.files || [])];
                      e.target.value = "";
                      if (files.length) addFiles(files);
                    }}
                  />
                </label>
                <span className={styles.muted}>Poți alege mai multe odată (și de pe telefon, inclusiv HEIC). Maximum {max}.</span>
              </div>
              {unusedOriginals.length ? (
                <div className={styles.row}>
                  <span className={styles.muted}>Fotografii originale neincluse:</span>
                  {unusedOriginals.map((src) => (
                    <button key={src} type="button" className={styles.btn} disabled={images.length >= max} onClick={() => change(() => setImages((l) => galleryAdd(l, src, max)))}>
                      <img className={styles.thumb} src={src} alt="" /> Readaugă
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className={styles.field}>
              <strong>Previzualizare (cum apare în catalog)</strong>
              <div className={styles.previewCard}>
                {preview.image ? <img src={preview.image} alt="" /> : <div className={styles.thumbEmpty}>Fotografie în curând</div>}
                <div>
                  <strong>{preview.title}</strong>
                  <div>{lei(item.priceCents)}</div>
                  {preview.description ? <p className={styles.previewText}>{preview.description}</p> : null}
                </div>
              </div>
            </div>

            {notice ? <p className={styles.notice} style={{ whiteSpace: "pre-line" }}>{notice}</p> : null}
            {err ? <p className={styles.error}>{err}</p> : null}
            <div className={styles.row}>
              <button
                type="button"
                className={styles.btnPrimary}
                disabled={saving || uploading > 0 || !dirty}
                onClick={() =>
                  save({
                    title: title.trim() === item.original.title ? "" : title,
                    description: description.trim() === item.original.description.trim() ? "" : description,
                    images,
                  })
                }
              >
                {saving ? "Se salvează…" : uploading ? "Așteaptă încărcarea…" : "Salvează prezentarea"}
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={saving || uploading > 0}
                onClick={() => window.confirm("Revii la denumirea, descrierea și fotografiile originale? Fotografiile adăugate de tine nu mai apar în catalog.") && save({ reset: true })}
              >
                Revino la original
              </button>
              <button type="button" className={styles.btn} onClick={close}>
                Închide
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
