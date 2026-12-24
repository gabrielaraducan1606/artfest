// src/features/productEditor/ProductEditorLayout.jsx
//
// Piesele vizuale COMUNE ale editorului de produs (Smart Listing: adăugare + editare; Admin):
//   EditorLayout        - coloana principală (~65%) + coloana secundară (~35%, fixă la derulare);
//                         pe telefon / fereastră îngustă: o singură coloană
//   EditorCard          - card cu titlu, pictogramă discretă și acțiuni
//   EditorFold          - secțiune extensibilă (<details>)
//   ProductPreviewCard  - ce vede clientul, din formularul NESALVAT + „Vezi cum vede clientul”
//   ProductReadinessCard- „împiedică publicarea” separat de „recomandări”, fiecare cu „Corectează”
//   EditorActionBar     - bara de jos (stare + acțiuni); se ascunde pe telefon cât e deschisă tastatura
// Componentele doar afișează: logica de salvare / validare rămâne în paginile care le folosesc.
import { useState } from "react";

import { previewSummary } from "./productEditorNav.js";
import styles from "./ProductEditorLayout.module.css";

export function EditorLayout({ main, aside, testId }) {
  return (
    <div className={styles.shell} data-testid={testId}>
      <div className={styles.layout}>
        <div className={styles.main}>{main}</div>
        <aside className={styles.aside} aria-label="Previzualizare și verificare">
          {aside}
        </aside>
      </div>
    </div>
  );
}

export function EditorCard({ id, title, icon, meta, actions, children, className = "", ariaLabel }) {
  const titleId = id ? `${id}-title` : undefined;
  return (
    <section id={id} className={`${styles.card} ${className}`} aria-labelledby={title ? titleId : undefined} aria-label={title ? undefined : ariaLabel}>
      {title || actions ? (
        <div className={styles.cardHead}>
          {title ? (
            <h2 id={titleId} className={styles.cardTitle}>
              {icon ? (
                <span className={styles.cardIcon} aria-hidden="true">
                  {icon}
                </span>
              ) : null}
              {title}
              {meta ? <span className={styles.cardMeta}>{meta}</span> : null}
            </h2>
          ) : (
            <span />
          )}
          {actions || null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function EditorFold({ id, title, icon, meta, defaultOpen = false, children }) {
  return (
    <details id={id} className={styles.fold} open={defaultOpen || undefined}>
      <summary>
        {icon ? (
          <span className={styles.cardIcon} aria-hidden="true">
            {icon}
          </span>
        ) : null}
        {title}
        {meta ? <span className={styles.cardMeta}>{meta}</span> : null}
      </summary>
      <div className={styles.foldBody}>{children}</div>
    </details>
  );
}

function PreviewImage({ src }) {
  const [broken, setBroken] = useState(false);
  if (!src || broken) {
    return (
      <span className={styles.previewPlaceholder} aria-hidden="true">
        🖼️
      </span>
    );
  }
  return <img className={styles.previewImage} src={src} alt="" onError={() => setBroken(true)} />;
}

/**
 * @param {{ form: object, resolveUrl?: Function, onOpenPreview?: Function, chips?: Array<{tone:string,text:string}>,
 *           children?: import("react").ReactNode, previewLabel?: string, buttonClassName?: string }} props
 */
export function ProductPreviewCard({ form, resolveUrl = (url) => url, onOpenPreview, chips = [], children, previewLabel = "Vezi cum vede clientul", buttonClassName = "" }) {
  const summary = previewSummary(form || {});
  return (
    <section className={styles.card} aria-label="Previzualizarea produsului" data-testid="editor-preview-card">
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle}>
          <span className={styles.cardIcon} aria-hidden="true">
            👁️
          </span>
          Previzualizare
        </h2>
        <span className={styles.cardMeta}>modificările nesalvate incluse</span>
      </div>
      {chips.length ? (
        <div className={styles.chips}>
          {chips.map((chip) => (
            <span key={chip.text} className={chip.tone === "ok" ? styles.chipOk : chip.tone === "warn" ? styles.chipWarn : styles.chip}>
              {chip.text}
            </span>
          ))}
        </div>
      ) : null}
      <div className={styles.preview}>
        <PreviewImage src={summary.mainImage ? resolveUrl(summary.mainImage) : null} />
        <div className={styles.previewInfo}>
          <p className={styles.previewTitle}>{summary.title || "Produs fără denumire"}</p>
          <span className={styles.previewPrice}>{summary.priceText}</span>
          <span className={styles.previewLine}>{summary.availabilityText}</span>
          {summary.configText ? <span className={styles.previewLine}>{summary.configText}</span> : null}
        </div>
      </div>
      {onOpenPreview ? (
        <button type="button" className={buttonClassName} onClick={onOpenPreview}>
          {previewLabel}
        </button>
      ) : null}
      {children}
    </section>
  );
}

/**
 * @param {{ errors: Array<{code?:string,message:string,target?:object}>, recommendations: Array, onGo: Function,
 *           title?: string, okText?: string, errorTitle?: string }} props
 */
export function ProductReadinessCard({
  errors = [],
  recommendations = [],
  onGo,
  title = "Verificarea produsului",
  okText = "Produsul poate fi publicat și comandat. Nu există probleme de configurare.",
  errorTitle = "Împiedică publicarea",
  children,
}) {
  return (
    <section id="editor-readiness" className={styles.card} aria-label={title} data-testid="editor-readiness">
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle}>
          <span className={styles.cardIcon} aria-hidden="true">
            {errors.length ? "⚠️" : "✓"}
          </span>
          {title}
        </h2>
        <span className={styles.cardMeta}>{errors.length ? `${errors.length} de corectat` : "în regulă"}</span>
      </div>

      {errors.length ? (
        <>
          <p className={styles.issueGroupTitleError}>{errorTitle}</p>
          <ul className={styles.issues} data-testid="editor-readiness-errors">
            {errors.map((item) => (
              <li key={item.code || item.message} className={styles.issueError}>
                <span aria-hidden="true">⛔</span>
                <span>{item.message}</span>
                {onGo && item.target ? (
                  <button type="button" className={styles.issueGo} onClick={() => onGo(item.target, item)}>
                    Corectează →
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className={styles.readyOk} role="status">
          <span aria-hidden="true">✓</span>
          <span>{okText}</span>
        </p>
      )}

      {recommendations.length ? (
        <details className={styles.tipFold}>
          <summary>
            Recomandări opționale ({recommendations.length}) · nu blochează
          </summary>
          <ul className={styles.issues} data-testid="editor-readiness-tips">
            {recommendations.map((item) => (
              <li key={item.code || item.message} className={styles.issueTip}>
                <span aria-hidden="true">💡</span>
                <span>{item.message}</span>
                {onGo && item.target ? (
                  <button type="button" className={styles.issueGo} onClick={() => onGo(item.target, item)}>
                    Mergi la câmp →
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {children}
    </section>
  );
}

/** Starea salvării, în cuvinte simple. */
export function SaveStatus({ saving = false, dirty = false, savedText = "", idleText = "Nicio modificare nesalvată" }) {
  if (saving)
    return (
      <span className={styles.barStatus} role="status">
        Se salvează…
      </span>
    );
  if (dirty)
    return (
      <span className={styles.barStatusDirty} role="status">
        ● Modificări nesalvate
      </span>
    );
  if (savedText)
    return (
      <span className={styles.barStatusOk} role="status">
        ✓ {savedText}
      </span>
    );
  return (
    <span className={styles.barStatus} role="status">
      {idleText}
    </span>
  );
}

export function EditorActionBar({ hidden = false, status, children, extra }) {
  return (
    <div className={`${styles.bar} ${hidden ? styles.barHidden : ""}`} data-editor-bar>
      {extra}
      {status}
      <span className={styles.barSpacer} />
      <div className={styles.barActions}>{children}</div>
    </div>
  );
}
