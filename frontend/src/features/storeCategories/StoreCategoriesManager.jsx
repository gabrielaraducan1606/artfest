// src/features/storeCategories/StoreCategoriesManager.jsx
//
// Administrarea categoriilor și subcategoriilor individuale ale UNUI magazin (2 niveluri).
// Vânzător: doar Pro / Business (backend 403 altfel; aici doar citire + upgrade discret).
// Admin (`admin`): corectură pe orice magazin, prin /api/admin/store-categories.
// Ștergerea unei categorii scoate doar legăturile; produsele rămân neatinse.
// storeSlug (opțional, doar vânzător): „Produse” = asocierea produselor existente cu o categorie.
// onChanged (opțional): după orice modificare salvată (ex. Store Builder reîncarcă previzualizarea).

import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDown, ArrowUp, Eye, EyeOff, Package, Pencil, Trash2 } from "lucide-react";
import StoreCategoryEditForm from "./StoreCategoryEditForm.jsx";
import StoreCategoryProducts from "./StoreCategoryProducts.jsx";
import { api } from "../../lib/api.js";
import {
  DEFAULT_STORE_CATEGORY_LIMITS,
  KEPT_NOTE,
  STORE_CATEGORIES_UPGRADE_URL,
  UPGRADE_NOTE,
  countCategories,
  reorderedIds,
  storeCategoriesUrl,
  storeCategoryErrorMessage,
} from "./storeCategoriesLogic.js";
import styles from "./StoreCategories.module.css";

export default function StoreCategoriesManager({ serviceId, admin = false, storeSlug = "", onChanged }) {
  const [state, setState] = useState({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null); // { kind: "ok" | "error", text }
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [editing, setEditing] = useState(null); // id-ul categoriei editate
  const [linking, setLinking] = useState(null); // id-ul categoriei pentru care se aleg produsele

  const base = storeCategoriesUrl({ serviceId, admin });

  const load = useCallback(async () => {
    try {
      const data = await api(base);
      setState({
        status: "ready",
        items: data?.items || [],
        canManage: Boolean(data?.canManage) || admin,
        limits: { ...DEFAULT_STORE_CATEGORY_LIMITS, ...(data?.limits || {}) },
      });
    } catch (error) {
      setState({ status: error?.status === 503 ? "unsupported" : "error", text: storeCategoryErrorMessage(error, "Nu am putut încărca categoriile.") });
    }
  }, [base, admin]);

  useEffect(() => {
    setState({ status: "loading" });
    load();
  }, [load]);

  async function run(request, okText) {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await request();
      await load();
      onChanged?.();
      if (okText) setMessage({ kind: "ok", text: okText });
      return true;
    } catch (error) {
      setMessage({ kind: "error", text: storeCategoryErrorMessage(error) });
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (state.status === "loading") return <p role="status">Se încarcă…</p>;
  if (state.status === "unsupported" || state.status === "error") {
    return <p role="alert" className={styles.error}>{state.text}</p>;
  }

  const { items, canManage, limits } = state;
  const total = countCategories(items);

  async function add(e) {
    e.preventDefault();
    if (!name.trim()) return;
    const ok = await run(
      () => api(base, { method: "POST", body: { name, parentId: parentId || null } }),
      "Categoria a fost adăugată."
    );
    if (ok) setName("");
  }

  const saveEdit = (c, body) => {
    if (!Object.keys(body).length) {
      setEditing(null);
      return;
    }
    run(() => api(`${base}/${encodeURIComponent(c.id)}`, { method: "PATCH", body }), "Categoria a fost salvată.").then((ok) => ok && setEditing(null));
  };

  const toggleVisible = (c) =>
    run(() => api(`${base}/${encodeURIComponent(c.id)}`, { method: "PATCH", body: { isVisible: !c.isVisible } }));

  const move = (siblings, c, direction, parent) => {
    const orderedIds = reorderedIds(siblings, c.id, direction);
    if (!orderedIds) return;
    run(() => api(`${base}/reorder`, { method: "POST", body: { parentId: parent || null, orderedIds } }));
  };

  const remove = (c) => {
    const products = c.productCount ? ` Este folosită la ${c.productCount} produse; produsele rămân, doar se scot din această categorie.` : "";
    if (!window.confirm(`Ștergi categoria „${c.name}”?${products}`)) return;
    run(() => api(`${base}/${encodeURIComponent(c.id)}`, { method: "DELETE" }), "Categoria a fost ștearsă.");
  };

  const linkingPanel = (c) =>
    linking === c.id && canManage && storeSlug && !admin ? (
      <StoreCategoryProducts
        storeSlug={storeSlug}
        category={c}
        onClose={() => {
          setLinking(null);
          load(); // numărul de produse din listă
        }}
        onChanged={onChanged}
      />
    ) : null;

  const row = (c, siblings, index, parent) => (
    <>
    <div className={styles.row}>
      {editing === c.id ? (
        <StoreCategoryEditForm category={c} limits={limits} busy={busy} onSave={(body) => saveEdit(c, body)} onCancel={() => setEditing(null)} />
      ) : (
        <>
          {c.imageUrl ? <img className={styles.thumb} src={c.imageUrl} alt="" loading="lazy" /> : null}
          <span className={styles.name}>
            {c.name}
            {c.isVisible ? null : <small className={styles.muted}> · ascunsă</small>}
            <small className={styles.muted}> · {c.productCount === 1 ? "1 produs" : `${c.productCount || 0} produse`}</small>
            {c.description ? <small className={styles.description}>{c.description}</small> : null}
          </span>
          {canManage ? (
            <span className={styles.actions}>
              <button type="button" className={styles.icon} disabled={busy || index === 0} onClick={() => move(siblings, c, -1, parent)} aria-label={`Mută mai sus: ${c.name}`}>
                <ArrowUp size={16} aria-hidden="true" />
              </button>
              <button type="button" className={styles.icon} disabled={busy || index === siblings.length - 1} onClick={() => move(siblings, c, 1, parent)} aria-label={`Mută mai jos: ${c.name}`}>
                <ArrowDown size={16} aria-hidden="true" />
              </button>
              <button type="button" className={styles.icon} disabled={busy} onClick={() => toggleVisible(c)} aria-label={c.isVisible ? `Ascunde: ${c.name}` : `Afișează: ${c.name}`}>
                {c.isVisible ? <Eye size={16} aria-hidden="true" /> : <EyeOff size={16} aria-hidden="true" />}
              </button>
              {storeSlug && !admin ? (
                <button
                  type="button"
                  className={styles.icon}
                  disabled={busy}
                  aria-pressed={linking === c.id}
                  onClick={() => setLinking(linking === c.id ? null : c.id)}
                  aria-label={`Produse în categoria: ${c.name}`}
                  title="Asociază produse"
                >
                  <Package size={16} aria-hidden="true" />
                </button>
              ) : null}
              <button type="button" className={styles.icon} disabled={busy} onClick={() => setEditing(c.id)} aria-label={`Editează: ${c.name}`}>
                <Pencil size={16} aria-hidden="true" />
              </button>
              <button type="button" className={styles.icon} disabled={busy} onClick={() => remove(c)} aria-label={`Șterge: ${c.name}`}>
                <Trash2 size={16} aria-hidden="true" />
              </button>
            </span>
          ) : null}
        </>
      )}
    </div>
    {linkingPanel(c)}
    </>
  );

  return (
    <div className={styles.manager} data-testid="store-categories-manager">
      {!canManage ? (
        <p className={styles.upgrade}>
          {items.length ? KEPT_NOTE : UPGRADE_NOTE} <Link to={STORE_CATEGORIES_UPGRADE_URL}>Vezi abonamentele</Link>
        </p>
      ) : null}

      <div aria-live="polite">
        {message ? <p className={message.kind === "ok" ? styles.ok : styles.error}>{message.text}</p> : null}
      </div>

      {canManage ? (
        <form className={styles.addForm} onSubmit={add}>
          <label className={styles.field}>
            Categorie nouă
            <input value={name} maxLength={limits.nameMax} onChange={(e) => setName(e.target.value)} placeholder="Ex: Căni pictate" />
          </label>
          <label className={styles.field}>
            Nivel
            <select value={parentId} onChange={(e) => setParentId(e.target.value)}>
              <option value="">Categorie principală</option>
              {items.map((root) => (
                <option key={root.id} value={root.id}>Subcategorie în „{root.name}”</option>
              ))}
            </select>
          </label>
          <button type="submit" className={styles.primary} disabled={busy || !name.trim() || total >= limits.perStore}>
            Adaugă
          </button>
          <small className={styles.muted}>
            {total}/{limits.perStore} categorii și subcategorii
          </small>
        </form>
      ) : null}

      {items.length ? (
        <ul className={styles.list}>
          {items.map((root, i) => (
            <li key={root.id}>
              {row(root, items, i, null)}
              {root.children?.length ? (
                <ul className={styles.children}>
                  {root.children.map((child, j) => (
                    <li key={child.id}>{row(child, root.children, j, root.id)}</li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.muted}>Magazinul nu are încă categorii individuale.</p>
      )}
    </div>
  );
}
