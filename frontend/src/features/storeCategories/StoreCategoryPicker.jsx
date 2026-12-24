// src/features/storeCategories/StoreCategoryPicker.jsx
//
// Asocierea multiplă a unui produs cu categoriile individuale ale magazinului (2 niveluri).
// Primește rezultatul useStoreCategorySelection. Pe Basic: doar citire + mențiune discretă de upgrade.

import { Link } from "react-router-dom";
import {
  KEPT_NOTE,
  STORE_CATEGORIES_UPGRADE_URL,
  UPGRADE_NOTE,
  VENDOR_STORE_CATEGORIES_URL,
} from "./storeCategoriesLogic.js";
import styles from "./StoreCategories.module.css";

export default function StoreCategoryPicker({ selection, admin = false, title = "Categoriile magazinului tău" }) {
  const { status, items, selected, toggle, canEdit, limited, limits, serviceId } = selection;
  if (status === "idle" || status === "unsupported") return null;

  const manageHref = `${VENDOR_STORE_CATEGORIES_URL}?magazin=${encodeURIComponent(serviceId || "")}`;

  return (
    <fieldset className={styles.picker} data-testid="store-category-picker">
      <legend className={styles.legend}>{title}</legend>

      {status === "loading" ? <p className={styles.muted}>Se încarcă…</p> : null}
      {status === "error" ? <p className={styles.muted}>Nu am putut încărca categoriile magazinului.</p> : null}

      {status === "ready" && !canEdit ? (
        <p className={styles.upgrade}>
          {items.length ? KEPT_NOTE : UPGRADE_NOTE}{" "}
          {admin ? null : <Link to={STORE_CATEGORIES_UPGRADE_URL}>Vezi abonamentele</Link>}
        </p>
      ) : null}

      {status === "ready" && canEdit && !items.length ? (
        <p className={styles.muted}>
          {/* Admin: textul nu se adresează furnizorului */}
          {admin ? "Magazinul nu are încă categorii individuale." : "Nu ai încă categorii individuale."}{" "}
          {admin ? null : <Link to={manageHref}>Creează categorii</Link>}
        </p>
      ) : null}

      {status === "ready" && items.length ? (
        <>
          {canEdit ? (
            <p className={styles.muted}>
              Poți alege mai multe ({selected.length}/{limits.perProduct}).
            </p>
          ) : null}
          <ul className={styles.tree}>
            {items.map((root) => (
              <li key={root.id}>
                <Check category={root} selected={selected} onToggle={toggle} disabled={!canEdit} />
                {root.children?.length ? (
                  <ul className={styles.children}>
                    {root.children.map((child) => (
                      <li key={child.id}>
                        <Check category={child} selected={selected} onToggle={toggle} disabled={!canEdit} />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
          {limited ? (
            <p role="alert" className={styles.warn}>
              Un produs poate avea cel mult {limits.perProduct} categorii individuale.
            </p>
          ) : null}
        </>
      ) : null}
    </fieldset>
  );
}

function Check({ category, selected, onToggle, disabled }) {
  return (
    <label className={styles.check}>
      <input
        type="checkbox"
        checked={selected.includes(category.id)}
        disabled={disabled}
        onChange={() => onToggle(category.id)}
      />
      <span>{category.name}</span>
      {category.isVisible === false ? <small className={styles.muted}> (ascunsă)</small> : null}
    </label>
  );
}
