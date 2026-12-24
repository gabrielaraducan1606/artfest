// Titlu / descriere SEO diferite pentru produse pe DOMENIUL PROPRIU (config.seo.products). Opțional; gol =
// titlul și descrierea produsului. Marketplace-ul nu este afectat. Serverul verifică la salvare că produsele
// aparțin magazinului (collectReferences) și limitele de text.
import { useState } from "react";
import styles from "./StoreBuilder.module.css";

export const SEO_PRODUCTS_MAX = 300;

export function withProductSeo(config, productId, patch) {
  const list = config.seo?.products || [];
  const exists = list.some((p) => p.productId === productId);
  const next = exists
    ? list.map((p) => (p.productId === productId ? { ...p, ...patch } : p))
    : [...list, { productId, title: "", description: "", ...patch }];
  return { ...config, seo: { ...config.seo, products: next } };
}

export function withoutProductSeo(config, productId) {
  const next = (config.seo?.products || []).filter((p) => p.productId !== productId);
  const seo = { ...config.seo };
  if (next.length) seo.products = next;
  else delete seo.products;
  return { ...config, seo };
}

export default function ProductSeoEditor({ config, products = [], onChange }) {
  const [picked, setPicked] = useState("");
  const list = config.seo?.products || [];
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const available = products.filter((p) => !list.some((x) => x.productId === String(p.id)));

  return (
    <div data-testid="product-seo-editor">
      <p className={styles.muted}>
        Opțional, pentru produse: alt titlu și altă descriere în Google, doar pe domeniul tău. Pe Artfest produsul rămâne neschimbat.
      </p>
      {list.map((item) => {
        const product = byId.get(item.productId);
        return (
          <div key={item.productId} className={styles.group}>
            <strong>{product?.title || "Produs"}</strong>
            <label className={styles.field}>
              Titlu (max. 70)
              <input
                type="text"
                maxLength={70}
                placeholder={product?.title || ""}
                value={item.title}
                onChange={(e) => onChange(withProductSeo(config, item.productId, { title: e.target.value }))}
              />
            </label>
            <label className={styles.field}>
              Descriere (max. 170)
              <textarea
                rows={2}
                maxLength={170}
                value={item.description}
                onChange={(e) => onChange(withProductSeo(config, item.productId, { description: e.target.value }))}
              />
            </label>
            <button type="button" className={styles.secondary} onClick={() => onChange(withoutProductSeo(config, item.productId))}>
              Revino la textele produsului
            </button>
          </div>
        );
      })}
      {available.length > 0 && list.length < SEO_PRODUCTS_MAX && (
        <div className={styles.field}>
          <label>
            Personalizează un produs{" "}
            <select value={picked} onChange={(e) => setPicked(e.target.value)}>
              <option value="">Alege produsul</option>
              {available.map((p) => (
                <option key={p.id} value={String(p.id)}>{p.title}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={styles.secondary}
            disabled={!picked}
            onClick={() => {
              onChange(withProductSeo(config, picked, {}));
              setPicked("");
            }}
          >
            Adaugă
          </button>
        </div>
      )}
    </div>
  );
}
