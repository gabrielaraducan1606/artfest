// src/features/storeBuilder/Storefront.jsx
//
// Desenează un magazin independent din buildStorefront(). ACELEAȘI componente servesc previzualizarea din
// editor, previzualizarea completă a ciornei și magazinul public (features/storefront/StorefrontApp.jsx):
// `linkFor(target)` dă adresa; fără el (miniaturi / editor) linkurile sunt inerte.
// Totul e text React (escapat); configurația nu poate aduce HTML sau CSS.

import { useId, useState } from "react";
import styles from "./Storefront.module.css";
import { isSoldOut, productOldPriceLabel, productPriceLabel } from "./storeBuilderLogic.js";

// stilurile comune ale paginilor magazinului (coș, checkout, cont, comandă): reexport intenționat, fără efect
// în producție; regula react-refresh afectează doar reîncărcarea rapidă din dezvoltare pentru acest fișier
// eslint-disable-next-line react-refresh/only-export-components
export { styles as storefrontStyles };

const cx = (...names) => names.map((n) => styles[n]).filter(Boolean).join(" ");

function Empty({ children }) {
  return <p className={styles.empty}>{children}</p>;
}

/** Cardul de produs, comun secțiunii „Produse recomandate” și listelor din magazin. */
export function ProductCard({ product: p, linkFor }) {
  const oldPrice = productOldPriceLabel(p);
  const soldOut = isSoldOut(p);
  return (
    <li className={cx("product", soldOut ? "isSoldOut" : "")}>
      <a className={styles.productLink} href={linkFor?.({ type: "product", ref: p.id })}>
        <span className={styles.productMedia}>
          {p.images?.[0] ? <img src={p.images[0]} alt={p.title} loading="lazy" /> : null}
          {soldOut || (oldPrice && p.discountPercent) ? (
            <span className={styles.badges}>
              {soldOut ? <span className={styles.soldOut}>Epuizat</span> : null}
              {!soldOut && oldPrice && p.discountPercent ? <span className={styles.discount}>-{p.discountPercent}%</span> : null}
            </span>
          ) : null}
        </span>
        <span className={styles.productText}>
          <span className={styles.productTitle}>{p.title}</span>
          <span className={styles.priceLine}>
            {oldPrice ? (
              <s className={styles.oldPrice}>
                <span className={styles.srOnly}>Preț inițial </span>
                {oldPrice}
              </s>
            ) : null}
            <span className={styles.price}>{productPriceLabel(p)}</span>
          </span>
        </span>
      </a>
    </li>
  );
}

/** Card de categorie / colecție: imaginea (dacă există), numele, descrierea scurtă și numărul de produse. */
function Tile({ item, href }) {
  const image = item.imageUrl || item.coverImage || null;
  // „0 produse” nu se afișează (categoria configurată, dar încă fără produse publice)
  const count = Number.isInteger(item.count) && item.count > 0 ? (item.count === 1 ? "1 produs" : `${item.count} produse`) : "";
  return (
    <li>
      <a className={cx("tile", image ? "tileWithImage" : "tilePlain")} href={href}>
        {image ? (
          <span className={styles.tileMedia}>
            <img src={image} alt="" loading="lazy" />
          </span>
        ) : (
          <span className={styles.tileMark} aria-hidden="true">
            {String(item.label || item.title || "?").trim().charAt(0).toUpperCase()}
          </span>
        )}
        <span className={styles.tileText}>
          <span className={styles.tileTitle}>{item.label || item.title}</span>
          {item.description ? <span className={styles.tileDescription}>{item.description}</span> : null}
          {count ? <small>{count}</small> : null}
        </span>
      </a>
    </li>
  );
}

/** Grila de produse, cu aspectul șablonului (spacious / dense / mosaic). */
export function ProductGrid({ products, layout, linkFor }) {
  return (
    <ul className={cx("products", `products_${layout.products}`)}>
      {products.map((p) => (
        <ProductCard key={p.id} product={p} linkFor={linkFor} />
      ))}
    </ul>
  );
}

function Section({ section, layout, linkFor, preview }) {
  const heading = section.title ? <h2 className={styles.heading}>{section.title}</h2> : null;

  switch (section.type) {
    case "hero":
      return (
        <section className={cx("hero", `hero_${layout.hero}`, section.imageUrl ? "" : "noImage")}>
          {section.imageUrl && layout.hero !== "plain" ? (
            <img className={styles.heroImage} src={section.imageUrl} alt="" />
          ) : null}
          <div className={styles.heroText}>
            <h1 className={styles.heroTitle}>{section.title}</h1>
            {section.subtitle ? <p className={styles.heroSubtitle}>{section.subtitle}</p> : null}
            {section.buttonLabel ? (
              <a className={styles.button} href={linkFor?.({ type: "products" })}>
                {section.buttonLabel}
              </a>
            ) : null}
          </div>
        </section>
      );

    case "featured_products": {
      if (!section.items.length && !preview) return null;
      const all = linkFor?.({ type: "products" });
      return (
        <section className={styles.section}>
          {heading || all ? (
            <div className={styles.sectionHead}>
              {heading || <span />}
              {all && section.items.length ? (
                <a className={styles.moreLink} href={all}>
                  Vezi toate produsele <span aria-hidden="true">→</span>
                </a>
              ) : null}
            </div>
          ) : null}
          {section.items.length ? (
            <ProductGrid products={section.items} layout={layout} linkFor={linkFor} />
          ) : (
            <Empty>Produsele tale publicate vor apărea aici.</Empty>
          )}
        </section>
      );
    }

    case "categories":
    case "collections": {
      const isCategory = section.type === "categories";
      if (!section.items.length && !preview) return null;
      return (
        <section className={cx("section", "tinted")}>
          {heading}
          {section.items.length ? (
            <ul className={styles.tiles}>
              {section.items.map((item) => (
                <Tile
                  key={item.id}
                  item={item}
                  href={linkFor?.(isCategory ? item.target : { type: "collection", ref: item.id })}
                />
              ))}
            </ul>
          ) : (
            <Empty>
              {isCategory
                ? "Categoriile magazinului tău (create în „Gestionează categoriile”) vor apărea aici. Fără ele, secțiunea nu apare pe site."
                : "Colecțiile tale vor apărea aici."}
            </Empty>
          )}
        </section>
      );
    }

    case "contact": {
      const lines = [section.body, section.email, section.phone].filter(Boolean);
      if (!lines.length && !preview) return null;
      return (
        <section className={styles.section}>
          {heading}
          {lines.map((line) => (
            <p key={line} className={styles.body}>{line}</p>
          ))}
          {lines.length ? null : <Empty>Datele de contact vor apărea aici.</Empty>}
        </section>
      );
    }

    default:
      if (!section.body && !preview) return null;
      return (
        <section className={cx("section", section.type === "about" ? `about_${layout.about}` : "")}>
          {heading}
          {section.imageUrl ? <img className={styles.textImage} src={section.imageUrl} alt="" loading="lazy" /> : null}
          {section.body ? <p className={styles.body}>{section.body}</p> : <Empty>Textul acestei secțiuni va apărea aici.</Empty>}
        </section>
      );
  }
}

// previzualizare: `onNavigate(target)` (ex. o categorie a magazinului) în loc de link real
function navLinkProps(target, linkFor, onNavigate) {
  if (!onNavigate) return { href: linkFor?.(target) };
  return {
    href: "#",
    onClick: (e) => {
      e.preventDefault();
      onNavigate(target);
    },
  };
}

export function StorefrontSections({ model, linkFor, preview = false, types = null }) {
  const sections = types ? model.sections.filter((s) => types.includes(s.type)) : model.sections;
  return sections.map((section) => (
    <Section key={section.id} section={section} layout={model.layout} linkFor={linkFor} preview={preview} />
  ));
}

/**
 * Antetul (logo, meniu cu submeniuri), conținutul și subsolul magazinului.
 * collapsibleNav: pe ecran îngust meniul se ascunde după butonul „Meniu” (site-ul complet, nu miniaturile).
 */
export function StorefrontFrame({ model, linkFor, onNavigate = null, collapsibleNav = false, homeHref, actions = null, children }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const navId = useId();
  const brand = (
    <>
      {model.logoUrl ? <img className={styles.logo} src={model.logoUrl} alt="" /> : null}
      <span>{model.name}</span>
    </>
  );
  return (
    <div className={styles.frame} style={model.cssVars}>
      <div className={styles.site}>
        <header className={cx("header", `header_${model.layout.header}`, collapsibleNav ? "collapsible" : "", menuOpen ? "menuOpen" : "")}>
          {homeHref ? (
            <a className={styles.brand} href={homeHref}>{brand}</a>
          ) : (
            <span className={styles.brand}>{brand}</span>
          )}
          {/* site-ul complet: pictograma coșului (editorul nu o primește) */}
          {actions ? <div className={styles.headerActions}>{actions}</div> : null}
          {collapsibleNav ? (
            <button
              type="button"
              className={styles.menuToggle}
              aria-expanded={menuOpen}
              aria-controls={navId}
              onClick={() => setMenuOpen((open) => !open)}
            >
              {menuOpen ? "Închide" : "Meniu"}
            </button>
          ) : null}
          <nav
            id={navId}
            className={styles.nav}
            aria-label={`Meniul magazinului ${model.name}`}
            onClick={(e) => {
              if (e.target.closest?.("a")) setMenuOpen(false);
            }}
          >
            {model.navigation.map((item, i) =>
              item.children?.length ? (
                <span key={i} className={styles.navGroup}>
                  <a {...navLinkProps(item.target, linkFor, onNavigate)} aria-haspopup="true">{item.label}</a>
                  <span className={styles.submenu} role="group" aria-label={`Submeniu ${item.label}`}>
                    {item.children.map((child, j) => (
                      <a key={j} {...navLinkProps(child.target, linkFor, onNavigate)}>{child.label}</a>
                    ))}
                  </span>
                </span>
              ) : (
                <a key={i} {...navLinkProps(item.target, linkFor, onNavigate)}>{item.label}</a>
              )
            )}
          </nav>
        </header>

        {/* site-ul complet are reperul „main”; miniaturile și editorul sunt deja în pagina Artfest */}
        {collapsibleNav ? <main className={styles.main}>{children}</main> : children}

        <footer className={styles.footer}>
          <div className={styles.footerMain}>
            <p className={styles.footerName}>{model.name}</p>
            {model.footerText ? <p>{model.footerText}</p> : null}
          </div>
          {model.contact?.email || model.contact?.phone ? (
            <p className={styles.footerContact}>
              {model.contact.email ? <span>{model.contact.email}</span> : null}
              {model.contact.phone ? <span>{model.contact.phone}</span> : null}
            </p>
          ) : null}
          {/* mențiune discretă, fără link spre marketplace; o ascunde doar white-label (decis de server) */}
          {model.platformCredit !== false ? <p className={styles.credit}>Creat cu Artfest</p> : null}
        </footer>
      </div>
    </div>
  );
}

export default function Storefront({ model, linkFor, preview = false, onNavigate = null }) {
  return (
    <StorefrontFrame model={model} linkFor={linkFor} onNavigate={onNavigate}>
      <StorefrontSections model={model} linkFor={linkFor} preview={preview} />
    </StorefrontFrame>
  );
}
