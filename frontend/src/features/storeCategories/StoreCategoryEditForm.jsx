// src/features/storeCategories/StoreCategoryEditForm.jsx
//
// Editarea unei categorii individuale: denumire, descriere scurtă, imagine reprezentativă.
// Imaginea trece prin infrastructura existentă a fotografiilor de produs (lib/productImages:
// optimizare în browser max 2400 px, fără metadate/GPS, HEIC convertit, upload R2 cu reîncercări).
// Backendul acceptă doar fișierul încărcat de cel care salvează (sau valoarea deja salvată).
// Redenumirea NU schimbă adresa categoriei (?categorie=).

import { useEffect, useRef, useState } from "react";
import { canRetryImageUpload, prepareAndUploadImage } from "../../lib/productImages/prepareAndUploadImage.js";
import { DEFAULT_STORE_CATEGORY_LIMITS, categoryEditPayload } from "./storeCategoriesLogic.js";
import styles from "./StoreCategories.module.css";

const STAGE_LABEL = { optimizing: "Se optimizează imaginea…", uploading: "Se încarcă imaginea…" };

export default function StoreCategoryEditForm({ category, limits = DEFAULT_STORE_CATEGORY_LIMITS, busy, onSave, onCancel }) {
  const [form, setForm] = useState({
    name: category.name || "",
    description: category.description || "",
    imageUrl: category.imageUrl || null,
  });
  const [upload, setUpload] = useState({ status: "idle", stage: null, error: "", retryable: false, file: null });
  const controllerRef = useRef(null);
  const fileRef = useRef(null);

  useEffect(() => () => controllerRef.current?.abort(), []);

  async function startUpload(file) {
    if (!file) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setUpload({ status: "uploading", stage: "optimizing", error: "", retryable: false, file });
    try {
      const url = await prepareAndUploadImage(file, {
        signal: controller.signal,
        onStage: (stage) => setUpload((prev) => ({ ...prev, stage })),
      });
      if (controller.signal.aborted) return;
      setForm((prev) => ({ ...prev, imageUrl: url }));
      setUpload({ status: "idle", stage: null, error: "", retryable: false, file: null });
    } catch (error) {
      if (error?.kind === "aborted" || controller.signal.aborted) return;
      setUpload({
        status: "error",
        stage: null,
        error: error?.message || "Nu am putut încărca imaginea.",
        retryable: canRetryImageUpload(error),
        file,
      });
    }
  }

  const uploading = upload.status === "uploading";
  const nameMax = limits.nameMax || DEFAULT_STORE_CATEGORY_LIMITS.nameMax;
  const descriptionMax = limits.descriptionMax || DEFAULT_STORE_CATEGORY_LIMITS.descriptionMax;

  return (
    <form
      className={styles.editForm}
      onSubmit={(e) => {
        e.preventDefault();
        if (uploading || !form.name.trim()) return;
        onSave(categoryEditPayload(category, form));
      }}
      aria-label={`Editează categoria ${category.name}`}
    >
      <label className={styles.field}>
        Denumire
        <input value={form.name} maxLength={nameMax} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus required />
        <small className={styles.muted}>Adresa categoriei rămâne aceeași la redenumire.</small>
      </label>

      <label className={styles.field}>
        Descriere (opțională)
        <textarea
          rows={3}
          value={form.description}
          maxLength={descriptionMax}
          onChange={(e) => setForm({ ...form, description: e.target.value })}
          placeholder="Câteva cuvinte despre produsele din această categorie"
        />
        <small className={styles.muted}>
          {form.description.length}/{descriptionMax}
        </small>
      </label>

      <div className={styles.field}>
        <span>Imagine reprezentativă (opțională)</span>
        <div className={styles.imageRow}>
          {form.imageUrl ? <img className={styles.thumbLarge} src={form.imageUrl} alt="" /> : <span className={styles.thumbEmpty} aria-hidden="true" />}
          <span className={styles.imageActions}>
            <input
              ref={fileRef}
              type="file"
              accept="image/*,.heic,.heif"
              hidden
              onChange={(e) => {
                startUpload(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <button type="button" className={styles.secondary} disabled={busy || uploading} onClick={() => fileRef.current?.click()}>
              {form.imageUrl ? "Schimbă imaginea" : "Alege imaginea"}
            </button>
            {form.imageUrl ? (
              <button type="button" className={styles.secondary} disabled={busy || uploading} onClick={() => setForm({ ...form, imageUrl: null })}>
                Elimină imaginea
              </button>
            ) : null}
          </span>
        </div>
        <div aria-live="polite">
          {uploading ? <small className={styles.muted}>{STAGE_LABEL[upload.stage] || "Se încarcă…"}</small> : null}
          {upload.status === "error" ? (
            <p className={styles.error}>
              {upload.error}{" "}
              {upload.retryable ? (
                <button type="button" className={styles.linkButton} onClick={() => startUpload(upload.file)}>
                  Încearcă din nou
                </button>
              ) : null}
            </p>
          ) : null}
        </div>
      </div>

      <span className={styles.editActions}>
        <button type="submit" className={styles.primary} disabled={busy || uploading || !form.name.trim()}>
          Salvează
        </button>
        <button
          type="button"
          className={styles.secondary}
          onClick={() => {
            controllerRef.current?.abort();
            onCancel();
          }}
        >
          Renunță
        </button>
      </span>
    </form>
  );
}
