// src/features/storefront/StorefrontApp.jsx
//
// Magazinul independent complet: pagina principală, toate produsele, categorii / subcategorii, colecții,
// pagina de produs, „Despre” și „Contact”. ACELAȘI component pentru:
//   - previzualizarea completă a ciornei (StorefrontPreviewPage, sub /vendor/store-builder/site/<id>);
//   - magazinul public pe domeniu (StorefrontPublicApp, de la rădăcină, versiunea publicată).
// Diferă doar `source` (de unde vin datele) și `basePath`. Desenul vine din features/storeBuilder/Storefront.jsx
// (același ca în editor), deci previzualizarea arată ca site-ul publicat.
//
// Coșul (în browser, separat pe fiecare magazin, validat pe server) există; checkout-ul / plățile / comenzile pe
// domeniul propriu NU există încă: „Finalizează comanda” e dezactivat. Previzualizarea are coșul ei de test.

import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { buildStorefront, availabilityLabel, productOldPriceLabel, productPriceLabel } from "../storeBuilder/storeBuilderLogic.js";
import { ProductGrid, StorefrontFrame, StorefrontSections, storefrontStyles as styles } from "../storeBuilder/Storefront.jsx";
import { variantFields } from "../../../../backend/src/lib/variantPricing.js";
import { SORT_OPTIONS, categoriesById, linkForTarget, listingQuery, storefrontPaths } from "./storefrontPaths.js";
import ProductPurchase from "./ProductPurchase.jsx";
import CartPage from "./CartPage.jsx";
import CheckoutPage from "./CheckoutPage.jsx";
import OrderPage from "./OrderPage.jsx";
import { AccountAddresses, AccountHome, AccountOrder, AccountOrders, AccountProfile, AccountProvider, AccountReset, AccountVerify, HeaderAccount } from "./AccountPages.jsx";
import useStorefrontCart from "./useStorefrontCart.js";

const SiteContext = createContext(null);
const useSite = () => useContext(SiteContext);

/** Încărcare simplă, anulată la schimbarea adresei (fără date „vechi” afișate pentru altă pagină). */
function useLoad(load, deps) {
  const [state, setState] = useState({ status: "loading" });
  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    load()
      .then((data) => alive && setState({ status: "ready", data }))
      .catch((error) => alive && setState({ status: "error", error }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

function usePageTitle(title) {
  const { store, titlePrefix } = useSite();
  useEffect(() => {
    const parts = [title, store?.name].filter(Boolean);
    document.title = `${titlePrefix || ""}${parts.join(" · ")}`;
  }, [title, store?.name, titlePrefix]);
}

function Loading() {
  return (
    <p className={styles.state} role="status">
      Se încarcă…
    </p>
  );
}

function NotFound({ title = "Pagina nu există" }) {
  const { paths } = useSite();
  usePageTitle(title);
  return (
    <div className={styles.state}>
      <h1>{title}</h1>
      <p>
        <a href={paths.home}>Înapoi la pagina principală</a>
      </p>
    </div>
  );
}

function LoadError({ state }) {
  if (state.error?.status === 404) return <NotFound />;
  return (
    <div className={styles.state} role="alert">
      <p>Nu am putut încărca pagina. Încearcă din nou.</p>
    </div>
  );
}

const plural = (n) => (n === 1 ? "1 produs" : `${n} produse`);

/* ------------------------------ pagina principală ------------------------------ */

function HomePage() {
  const { source, site, linkFor } = useSite();
  usePageTitle("");
  // primele produse (cele mai noi), pentru „Produse recomandate”; produsele alese manual se caută printre ele
  const state = useLoad(() => source.products({}), [source]);
  const model = useMemo(
    () =>
      buildStorefront({
        config: site.config,
        store: site.store,
        products: state.status === "ready" ? state.data.items : [],
        content: site.content,
        storeCategories: site.storeCategories,
        platformCredit: site.platformCredit,
      }),
    [site, state]
  );
  if (state.status === "loading") return <Loading />;
  return <StorefrontSections model={model} linkFor={linkFor} />;
}

/* ------------------------------ „Despre” / „Contact” ------------------------------ */

function InfoPage({ types, title }) {
  const { site, linkFor } = useSite();
  usePageTitle(title);
  const model = useMemo(
    () => buildStorefront({ config: site.config, store: site.store, content: site.content, storeCategories: site.storeCategories }),
    [site]
  );
  const shown = model.sections.filter(
    (s) => types.includes(s.type) && (s.body || s.email || s.phone || s.imageUrl)
  );
  if (!shown.length) {
    return (
      <div className={styles.page}>
        <h1 className={styles.pageTitle}>{title}</h1>
        <p>Informațiile vor fi disponibile în curând.</p>
      </div>
    );
  }
  return <StorefrontSections model={{ ...model, sections: shown }} linkFor={linkFor} />;
}

/* ------------------------------ liste de produse ------------------------------ */

function CategoryChips({ filter }) {
  const { site, paths } = useSite();
  const tree = site.storeCategories || [];
  if (!tree.length) return null;
  const current = filter.type === "category" ? filter.category : null;
  const root = filter.type === "category" ? filter.root : null;
  // pe o categorie: subcategoriile ei; altfel: categoriile principale
  const items = root ? root.children : tree;
  if (!items.length && !root) return null;
  return (
    <nav aria-label="Categorii" className={styles.chips}>
      {root ? (
        <a className={styles.chip} href={paths.category(root.slug)} aria-current={current?.id === root.id ? "page" : undefined}>
          Tot din {root.name}
        </a>
      ) : (
        <a className={styles.chip} href={paths.products()} aria-current={filter.type === "all" ? "page" : undefined}>
          Toate produsele
        </a>
      )}
      {items.map((c) => (
        <a key={c.id} className={styles.chip} href={paths.category(c.slug)} aria-current={current?.id === c.id ? "page" : undefined}>
          {c.name}
        </a>
      ))}
    </nav>
  );
}

function listingHeading(filter) {
  switch (filter?.type) {
    case "category":
      return { title: filter.category.name, intro: filter.category.description || "", image: filter.category.imageUrl || null };
    case "collection":
      return { title: filter.collection.title, intro: filter.collection.description || "", image: filter.collection.coverImage || null };
    default:
      return { title: "Toate produsele", intro: "", image: null };
  }
}

function ListingPage({ kind }) {
  const { source, model, paths, linkFor } = useSite();
  const params = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const base = listingQuery(search);
  const query = { ...base, ...(kind === "category" ? { categorie: params.slug } : {}), ...(kind === "collection" ? { colectie: params.id } : {}) };
  const key = JSON.stringify(query);
  const state = useLoad(() => source.products(query), [source, key]);
  const heading = state.status === "ready" ? listingHeading(state.data.filter) : null;
  usePageTitle(heading?.title || "");

  if (state.status === "loading") return <Loading />;
  if (state.status === "error") return <LoadError state={state} />;

  const { items, page, pages, total, filter } = state.data;
  const pageUrl = (n) => {
    const q = { ...base, pagina: n };
    if (kind === "category") return paths.category(params.slug, q);
    if (kind === "collection") return `${paths.collection(params.id)}${n > 1 ? `?pagina=${n}` : ""}`;
    return paths.products(q);
  };
  const changeSort = (sort) => {
    const q = { ...base, sort: sort === "noi" ? "" : sort, pagina: "" };
    if (kind === "category") navigate(paths.category(params.slug, q));
    else if (kind === "collection") navigate(paths.collection(params.id));
    else navigate(paths.products(q));
  };

  return (
    <div className={styles.page}>
      <nav aria-label="Navigare" className={styles.crumbs}>
        <a href={paths.home}>Acasă</a>
        <span aria-hidden="true">›</span>
        {filter.type === "category" && filter.root.id !== filter.category.id ? (
          <>
            <a href={paths.category(filter.root.slug)}>{filter.root.name}</a>
            <span aria-hidden="true">›</span>
          </>
        ) : filter.type !== "all" ? (
          <>
            <a href={paths.products()}>Produse</a>
            <span aria-hidden="true">›</span>
          </>
        ) : null}
        <span aria-current="page">{heading.title}</span>
      </nav>
      <h1 className={styles.pageTitle}>{heading.title}</h1>
      {heading.image ? <img className={styles.categoryImage} src={heading.image} alt="" /> : null}
      {heading.intro ? <p className={styles.pageIntro}>{heading.intro}</p> : null}
      {kind !== "collection" ? <CategoryChips filter={filter} /> : null}

      <div className={styles.toolbar}>
        <span role="status">{plural(total)}</span>
        {kind !== "collection" ? (
          <label>
            Ordonează{" "}
            <select value={base.sort || "noi"} onChange={(e) => changeSort(e.target.value)}>
              {SORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>

      {items.length ? (
        <ProductGrid products={items} layout={model.layout} linkFor={linkFor} />
      ) : (
        <p className={styles.empty}>Nu există încă produse aici.</p>
      )}

      {pages > 1 ? (
        <nav aria-label="Pagini" className={styles.pager}>
          {page > 1 ? <a href={pageUrl(page - 1)}>Înapoi</a> : null}
          <span>
            Pagina {page} din {pages}
          </span>
          {page < pages ? <a href={pageUrl(page + 1)}>Înainte</a> : null}
        </nav>
      ) : null}
    </div>
  );
}

/* ------------------------------ pagina de produs ------------------------------ */

// intervalul vine de pe server (prețul variantelor + reducerea domeniului propriu), nu se calculează aici
function priceText(product) {
  const range = product.purchase?.priceRange;
  if (!Number.isFinite(range?.minCents) || range.minCents === range.maxCents) return productPriceLabel(product);
  return `De la ${productPriceLabel({ ...product, price: range.minCents / 100 })}`;
}

const DETAILS = [
  ["materialMain", "Material"],
  ["technique", "Tehnică"],
  ["dimensions", "Dimensiuni"],
  ["color", "Culoare"],
  ["careInstructions", "Îngrijire"],
];

function ProductPage() {
  const { source, paths, cart, preview } = useSite();
  const { id } = useParams();
  const state = useLoad(() => source.product(id), [source, id]);
  const [image, setImage] = useState(0);
  useEffect(() => setImage(0), [id]);
  const product = state.status === "ready" ? state.data.product : null;
  usePageTitle(product?.title || "");

  if (state.status === "loading") return <Loading />;
  if (state.status === "error") {
    return state.error?.status === 404 ? <NotFound title="Produsul nu este disponibil" /> : <LoadError state={state} />;
  }

  const images = Array.isArray(product.images) ? product.images.filter(Boolean) : [];
  const oldPrice = productOldPriceLabel(product);
  const fields = variantFields(product);
  // cu variante de ales: prețul îl afișează ProductPurchase (al combinației, de pe server)
  const purchaseShowsPrice = product.purchase?.canAddToCart && fields.some((f) => !f.repeated);
  const details = DETAILS.filter(([key]) => product[key]);
  const firstCategory = product.storeCategories?.[0];

  return (
    <div className={styles.page}>
      <nav aria-label="Navigare" className={styles.crumbs}>
        <a href={paths.home}>Acasă</a>
        <span aria-hidden="true">›</span>
        {firstCategory ? <a href={paths.category(firstCategory.slug)}>{firstCategory.name}</a> : <a href={paths.products()}>Produse</a>}
        <span aria-hidden="true">›</span>
        <span aria-current="page">{product.title}</span>
      </nav>
      <div className={styles.productPage}>
        <div className={styles.gallery}>
          {images.length ? (
            <img className={styles.galleryMain} src={images[Math.min(image, images.length - 1)]} alt={product.title} />
          ) : (
            <span className={styles.galleryMain} aria-hidden="true" />
          )}
          {images.length > 1 ? (
            <div className={styles.thumbs}>
              {images.map((src, i) => (
                <button key={src + i} type="button" aria-pressed={i === image} aria-label={`Fotografia ${i + 1}`} onClick={() => setImage(i)}>
                  <img src={src} alt="" loading="lazy" />
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className={styles.productInfo}>
          <h1>{product.title}</h1>
          {purchaseShowsPrice ? null : (
          <div className={`${styles.priceLine} ${styles.bigPrice}`}>
            {oldPrice ? (
              <s className={styles.oldPrice}>
                <span className={styles.srOnly}>Preț inițial </span>
                {oldPrice}
              </s>
            ) : null}
            <span>{priceText(product)}</span>
            {oldPrice && product.discountPercent ? <span className={styles.discount}>-{product.discountPercent}%</span> : null}
          </div>
          )}
          {availabilityLabel(product) ? <p className={styles.availability}>{availabilityLabel(product)}</p> : null}

          {/* variante, personalizare, cantitate, „Adaugă în coș” (coșul din browser; nicio comandă) */}
          <ProductPurchase product={product} source={source} cart={cart} paths={paths} preview={preview} />

          {product.description ? <p className={styles.description}>{product.description}</p> : null}
          {details.length ? (
            <dl className={styles.details}>
              {details.map(([key, label]) => (
                <div key={key} style={{ display: "contents" }}>
                  <dt>{label}</dt>
                  <dd>{product[key]}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ aplicația ------------------------------ */

/** Linkurile interne nu reîncarcă pagina (navigare în aplicație); restul (taburi noi, alte site-uri) rămân normale. */
function CartRoute() {
  const { source, cart, paths, preview } = useSite();
  usePageTitle("Coș");
  return <CartPage source={source} cart={cart} paths={paths} preview={preview} />;
}

function CheckoutRoute() {
  const { source, cart, paths, preview } = useSite();
  usePageTitle("Finalizarea comenzii");
  return <CheckoutPage source={source} cart={cart} paths={paths} preview={preview} />;
}

function AccountRoute({ page: Page, title }) {
  const { paths } = useSite();
  usePageTitle(title);
  return <Page paths={paths} />;
}

function OrderRoute() {
  const { source, paths } = useSite();
  usePageTitle("Comanda ta");
  return <OrderPage source={source} paths={paths} />;
}

/** Pictograma coșului din antet, cu numărul de produse. */
function HeaderCart({ href, count }) {
  const label = count === 1 ? "Coș: 1 produs" : `Coș: ${count} produse`;
  return (
    <a href={href} className={styles.headerCart} aria-label={label} data-testid="sf-header-cart">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
        <path d="M3 4h2l2.2 10.2a2 2 0 0 0 2 1.6h7.6a2 2 0 0 0 2-1.5L20.5 8H6.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="10" cy="19.5" r="1.4" fill="currentColor" />
        <circle cx="17" cy="19.5" r="1.4" fill="currentColor" />
      </svg>
      {count > 0 ? <span className={styles.headerCartCount}>{count > 99 ? "99+" : count}</span> : null}
    </a>
  );
}

function useInternalLinks(basePath) {
  const navigate = useNavigate();
  return (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target.closest?.("a[href]");
    if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
    const url = new URL(anchor.href, window.location.href);
    if (url.origin !== window.location.origin) return;
    if (basePath && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return;
    event.preventDefault();
    navigate(`${url.pathname}${url.search}`);
  };
}

/**
 * @param {{ source, site, basePath?: string, titlePrefix?: string }} props
 *   site = răspunsul source.site(): { store, config, storeCategories, content, platformCredit }
 */
export default function StorefrontApp({ source, site, basePath = "", titlePrefix = "" }) {
  const location = useLocation();
  const onClick = useInternalLinks(basePath);
  const cart = useStorefrontCart(source);
  const preview = source?.mode === "preview";

  const value = useMemo(() => {
    const paths = storefrontPaths(basePath);
    const categories = categoriesById(site.storeCategories);
    const linkFor = (target) => linkForTarget(target, { paths, categories }) || undefined;
    const model = buildStorefront({
      config: site.config,
      store: site.store,
      content: site.content,
      storeCategories: site.storeCategories,
      platformCredit: site.platformCredit,
    });
    return { source, site, store: site.store, paths, linkFor, model, titlePrefix };
  }, [source, site, basePath, titlePrefix]);
  const context = useMemo(() => ({ ...value, cart, preview }), [value, cart, preview]);

  // pagină nouă = de sus (înapoi / înainte păstrează comportamentul browserului)
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [location.pathname]);

  return (
    <SiteContext.Provider value={context}>
      <AccountProvider api={preview ? null : source?.account || null}>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
      <div onClick={onClick} data-testid="storefront-app">
        <StorefrontFrame
          model={value.model}
          linkFor={value.linkFor}
          collapsibleNav
          homeHref={value.paths.home}
          actions={
            <>
              <HeaderAccount href={value.paths.account} />
              <HeaderCart href={value.paths.cart} count={cart.count} />
            </>
          }
        >
          <Routes>
            <Route index element={<HomePage />} />
            <Route path="produse" element={<ListingPage kind="all" />} />
            <Route path="categorie/:slug" element={<ListingPage kind="category" />} />
            <Route path="colectie/:id" element={<ListingPage kind="collection" />} />
            <Route path="produs/:id" element={<ProductPage />} />
            <Route path="cos" element={<CartRoute />} />
            <Route path="finalizare-comanda" element={<CheckoutRoute />} />
            <Route path="comanda/:id" element={<OrderRoute />} />
            <Route path="cont" element={<AccountRoute page={AccountHome} title="Contul meu" />} />
            <Route path="cont/verificare" element={<AccountRoute page={AccountVerify} title="Confirmarea emailului" />} />
            <Route path="cont/resetare-parola" element={<AccountRoute page={AccountReset} title="Parolă nouă" />} />
            <Route path="cont/comenzi" element={<AccountRoute page={AccountOrders} title="Comenzile mele" />} />
            <Route path="cont/comenzi/:id" element={<AccountRoute page={AccountOrder} title="Comanda" />} />
            <Route path="cont/adrese" element={<AccountRoute page={AccountAddresses} title="Adresele mele" />} />
            <Route path="cont/profil" element={<AccountRoute page={AccountProfile} title="Date personale" />} />
            <Route path="despre" element={<InfoPage types={["about", "text"]} title="Despre noi" />} />
            <Route path="contact" element={<InfoPage types={["contact"]} title="Contact" />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </StorefrontFrame>
      </div>
      </AccountProvider>
    </SiteContext.Provider>
  );
}
