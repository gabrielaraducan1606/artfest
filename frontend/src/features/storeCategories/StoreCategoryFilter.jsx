// src/features/storeCategories/StoreCategoryFilter.jsx
//
// Meniul de categorii individuale de pe pagina magazinului din marketplace (Pro / Business).
// Același filtru ca până acum (useStoreCategoryFilter: rutele publice + ?categorie=<slug> în adresă);
// se schimbă doar prezentarea:
//   - calculator: butonul „Categorii” (hamburger) deschide / închide un meniu lateral lângă produse;
//     închis, lista de produse folosește toată lățimea;
//   - telefon: același buton deschide un sertar lateral, derulabil; alegerea unei categorii îl închide.
// Fără categorii publice (Basic, magazin în afara marketplace-ului) randează doar produsele: aspectul standard.

import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Menu, X } from "lucide-react";
import { categoryMenuLabel, expandedRootIds } from "./storeCategoriesLogic.js";
import styles from "./StoreCategories.module.css";

const DESKTOP_QUERY = "(min-width: 900px)";

function useIsDesktop() {
  const get = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(DESKTOP_QUERY).matches;
  const [desktop, setDesktop] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia(DESKTOP_QUERY);
    const on = () => setDesktop(mq.matches);
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, []);
  return desktop;
}

function CategoryTree({ filter, expanded, onToggle, onPick }) {
  const { categories, active } = filter;
  const item = (c, label = c.name) => (
    <button
      type="button"
      className={styles.menuItem}
      aria-current={active?.id === c.id ? "true" : undefined}
      onClick={() => onPick(c.slug)}
    >
      {label}
    </button>
  );
  return (
    <ul className={styles.menuList}>
      <li>
        <button type="button" className={styles.menuItem} aria-current={!active ? "true" : undefined} onClick={() => onPick("")}>
          Toate produsele
        </button>
      </li>
      {categories.map((root) => {
        const open = expanded.includes(root.id);
        const subId = `store-cat-${root.id}`;
        return (
          <li key={root.id}>
            {root.children?.length ? (
              <>
                <div className={styles.menuRoot}>
                  {item(root)}
                  <button
                    type="button"
                    className={styles.menuExpand}
                    aria-expanded={open}
                    aria-controls={subId}
                    onClick={() => onToggle(root.id)}
                    aria-label={`${open ? "Restrânge" : "Extinde"} subcategoriile din ${root.name}`}
                  >
                    <ChevronDown size={16} aria-hidden="true" className={open ? styles.chevronOpen : undefined} />
                  </button>
                </div>
                <ul id={subId} className={styles.menuChildren} hidden={!open}>
                  <li>{item(root, `Tot din ${root.name}`)}</li>
                  {root.children.map((c) => (
                    <li key={c.id}>{item(c)}</li>
                  ))}
                </ul>
              </>
            ) : (
              item(root)
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default function StoreCategoryFilter({ filter, children }) {
  const { categories, active, root, select } = filter;
  const desktop = useIsDesktop();
  const [open, setOpen] = useState(() => (typeof window !== "undefined" && window.matchMedia?.(DESKTOP_QUERY).matches) || false);
  const [expanded, setExpanded] = useState(() => expandedRootIds([], root));
  const panelId = useId();
  const drawerRef = useRef(null);
  const buttonRef = useRef(null);

  // categoria aleasă (inclusiv din adresă / înapoi) își deschide grupul
  useEffect(() => {
    setExpanded((ids) => expandedRootIds(ids, root));
  }, [root]);

  // sertarul de pe telefon: Escape închide, pagina din spate nu se derulează, focusul revine pe buton
  const drawerOpen = open && !desktop;
  useEffect(() => {
    if (!drawerOpen) return undefined;
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    drawerRef.current?.focus();
    const onKey = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    const button = buttonRef.current;
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      button?.focus?.();
    };
  }, [drawerOpen]);

  if (!categories.length) return children;

  const pick = (slug) => {
    select(slug);
    if (!desktop) setOpen(false);
  };
  const toggleRoot = (id) => setExpanded((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  const tree = <CategoryTree filter={filter} expanded={expanded} onToggle={toggleRoot} onPick={pick} />;

  return (
    <div className={styles.menuWrap} data-testid="store-category-filter">
      <div className={styles.menuToolbar}>
        <button
          ref={buttonRef}
          type="button"
          className={styles.menuButton}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((v) => !v)}
        >
          <Menu size={18} aria-hidden="true" />
          Categorii
        </button>
        <span className={styles.menuCurrent} aria-live="polite">{categoryMenuLabel(active, root)}</span>
      </div>

      <div className={`${styles.menuLayout} ${open && desktop ? styles.menuLayoutOpen : ""}`}>
        {desktop ? (
          open ? (
            <nav id={panelId} className={styles.menuAside} aria-label="Categoriile magazinului">
              {tree}
            </nav>
          ) : null
        ) : drawerOpen ? (
          <div className={styles.drawerBackdrop} onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
            <nav
              id={panelId}
              ref={drawerRef}
              className={styles.drawer}
              role="dialog"
              aria-modal="true"
              aria-label="Categoriile magazinului"
              tabIndex={-1}
            >
              <div className={styles.drawerHead}>
                <strong>Categorii</strong>
                <button type="button" className={styles.icon} onClick={() => setOpen(false)} aria-label="Închide categoriile">
                  <X size={18} aria-hidden="true" />
                </button>
              </div>
              <div className={styles.drawerBody}>{tree}</div>
            </nav>
          </div>
        ) : null}

        <div className={styles.menuMain}>
          {active && (active.description || active.imageUrl) ? (
            <div className={styles.categoryIntro} data-testid="store-category-intro">
              {active.imageUrl ? <img src={active.imageUrl} alt="" loading="lazy" /> : null}
              {active.description ? <p>{active.description}</p> : null}
            </div>
          ) : null}
          {children}
        </div>
      </div>
    </div>
  );
}
