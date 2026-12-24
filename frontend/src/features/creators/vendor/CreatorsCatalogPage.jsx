// src/features/creators/vendor/CreatorsCatalogPage.jsx
//
// Artfest Creators 1b - catalogul influencerilor pentru vânzători (/vendor/influenceri).
// Filtrele stau în URL (link distribuibil, butonul Înapoi funcționează); filtrarea,
// sortarea și paginarea se fac pe server - aici se încarcă doar pagina curentă.

import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight, Info, MapPin, Search, SlidersHorizontal, UserRound } from "lucide-react";

import { api } from "../../../lib/api";
import { friendlyError } from "../creatorsLogic.js";
import {
  CATALOG_API,
  EMPTY_FILTERS,
  activeFilterCount,
  apiQueryFromFilters,
  catalogProfilePath,
  filtersFromSearch,
  followersText,
  pageItems,
  priceText,
  resultsLabel,
  searchFromFilters,
  withFilter,
} from "./creatorsCatalogLogic.js";
import styles from "./CreatorsCatalog.module.css";
import VendorInfluencersTabs from "../collabs/VendorInfluencersTabs.jsx";
import { COLLAB_PATHS } from "../collabs/collabLogic.js";

const PAGE_SIZE = 12;
const cx = (...xs) => xs.filter(Boolean).join(" ");

function useCatalogOptions() {
  const [options, setOptions] = useState(null);
  useEffect(() => {
    let alive = true;
    api(`${CATALOG_API}/options`)
      .then((o) => alive && setOptions(o))
      .catch(() => alive && setOptions({ niches: [], platforms: [], collabTypes: [], sorts: [], categories: [], groups: [] }));
    return () => {
      alive = false;
    };
  }, []);
  return options;
}

export default function CreatorsCatalogPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const filters = useMemo(() => filtersFromSearch(location.search), [location.search]);
  const options = useCatalogOptions();

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [query, setQuery] = useState(filters.q);
  const requestId = useRef(0);
  const topRef = useRef(null);

  const setFilters = (next, { replace = false } = {}) => {
    navigate({ pathname: location.pathname, search: searchFromFilters(next) }, { replace });
  };

  // căutarea după nume: trimisă după o scurtă pauză la tastare
  useEffect(() => setQuery(filters.q), [filters.q]);
  useEffect(() => {
    if (query === filters.q) return undefined;
    const t = setTimeout(() => setFilters(withFilter(filters, "q", query), { replace: true }), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  useEffect(() => {
    const id = ++requestId.current;
    setLoading(true);
    setError("");
    api(`${CATALOG_API}${apiQueryFromFilters(filters, PAGE_SIZE)}`)
      .then((res) => {
        if (id === requestId.current) setData(res);
      })
      .catch((e) => {
        if (id === requestId.current) setError(friendlyError(e, "Nu am putut încărca creatorii. Încearcă din nou."));
      })
      .finally(() => {
        if (id === requestId.current) setLoading(false);
      });
  }, [filters, reloadKey]);

  const change = (key) => (event) => setFilters(withFilter(filters, key, event.target.value));
  const goToPage = (page) => {
    setFilters(withFilter(filters, "page", page));
    topRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const reset = () => {
    setQuery("");
    setFilters({ ...EMPTY_FILTERS, collab: filters.collab });
  };

  const groupedCategories = useMemo(() => {
    const groups = options?.groups || [];
    return groups.map((g) => ({ ...g, items: (options?.categories || []).filter((c) => c.group === g.group) }));
  }, [options]);

  const count = activeFilterCount(filters);
  const items = data?.items || [];

  return (
    <main className={styles.page} ref={topRef}>
      <header className={styles.pageHead}>
        <Link to="/desktop" className={styles.backLink}>
          <ChevronLeft size={16} aria-hidden="true" /> Înapoi la dashboard
        </Link>
        <h1 className={styles.pageTitle}>Creatori Artfest pentru magazinul tău</h1>
        <p className={styles.pageSubtitle}>
          Profiluri de creatori de conținut aprobate de echipa Artfest. Filtrează după nișă, categoriile de produse, platformă și
          tipul colaborării.
        </p>
      </header>

      <VendorInfluencersTabs />

      <p className={styles.notice}>
        <Info size={16} aria-hidden="true" style={{ flex: "0 0 auto", marginTop: 1 }} />
        <span>
          Numărul de urmăritori și tarifele sunt declarate de creatori. Tarifele sunt orientative și nu reprezintă o ofertă
          contractuală finală.
        </span>
      </p>

      <div className={styles.collabTabs} role="group" aria-label="Tipul colaborării">
        {[
          { value: "", label: "Toate colaborările" },
          ...(options?.collabTypes || []).map((c) => ({ value: c.value, label: c.label })),
        ].map((tab) => (
          <button
            key={tab.value || "all"}
            type="button"
            className={styles.collabTab}
            aria-pressed={filters.collab === tab.value}
            onClick={() => setFilters(withFilter(filters, "collab", tab.value))}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <form className={styles.filters} data-open={filtersOpen ? "true" : "false"} role="search" onSubmit={(e) => e.preventDefault()}>
        <label className={cx(styles.field, styles.fieldSearch)}>
          <span className={styles.fieldLabel}>Caută după nume</span>
          <span className={styles.searchWrap}>
            <Search size={16} aria-hidden="true" />
            <input
              className={styles.input}
              type="search"
              value={query}
              maxLength={80}
              placeholder="Nume sau @cont"
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Caută după nume"
            />
          </span>
        </label>

        <button type="button" className={cx(styles.btn, styles.mobileFilterToggle)} aria-expanded={filtersOpen} onClick={() => setFiltersOpen((v) => !v)}>
          <SlidersHorizontal size={16} aria-hidden="true" /> Filtre{count ? ` (${count})` : ""}
        </button>

        <label className={cx(styles.field, styles.collapsible)}>
          <span className={styles.fieldLabel}>Nișă</span>
          <select className={styles.select} value={filters.niche} onChange={change("niche")}>
            <option value="">Toate nișele</option>
            {(options?.niches || []).map((n) => (
              <option key={n.value} value={n.value}>
                {n.label}
              </option>
            ))}
          </select>
        </label>

        <label className={cx(styles.field, styles.collapsible)}>
          <span className={styles.fieldLabel}>Categorie de produse</span>
          <select className={styles.select} value={filters.category} onChange={change("category")}>
            <option value="">Toate categoriile</option>
            {groupedCategories.map((g) => (
              <optgroup key={g.value} label={g.label}>
                <option value={g.value}>{`Toată grupa: ${g.label}`}</option>
                {g.items.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>

        <label className={cx(styles.field, styles.collapsible)}>
          <span className={styles.fieldLabel}>Platformă</span>
          <select className={styles.select} value={filters.platform} onChange={change("platform")}>
            <option value="">Toate platformele</option>
            {(options?.platforms || []).map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </label>

        <label className={cx(styles.field, styles.collapsible)}>
          <span className={styles.fieldLabel}>Buget maxim (lei)</span>
          <input
            className={styles.input}
            type="number"
            inputMode="numeric"
            min={1}
            max={options?.limits?.budgetMaxLei || 100000}
            step={1}
            placeholder="Ex. 500"
            defaultValue={filters.budgetMax}
            key={`budget-${filters.budgetMax}`}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v === filters.budgetMax) return;
              if (v === "" || (/^\d{1,6}$/.test(v) && Number(v) > 0)) setFilters(withFilter(filters, "budgetMax", v));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            aria-describedby="budget-help"
          />
        </label>

        <label className={cx(styles.field, styles.collapsible)}>
          <span className={styles.fieldLabel}>Sortare</span>
          <select className={styles.select} value={filters.sort} onChange={change("sort")}>
            {(options?.sorts?.length ? options.sorts : [{ value: "relevance", label: "Cele mai potrivite" }]).map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>

        <div className={cx(styles.filtersActions, styles.collapsible)}>
          <button type="button" className={styles.btn} onClick={reset} disabled={!count}>
            Resetează filtrele
          </button>
        </div>
        <span id="budget-help" hidden>
          Afișează creatorii care acceptă colaborări plătite și au declarat un tarif orientativ până la această sumă.
        </span>
      </form>

      <div className={styles.resultsBar} aria-live="polite">
        <span>{loading && !data ? "Se încarcă…" : resultsLabel(data?.total)}</span>
        {filters.budgetMax ? <span>Bugetul se compară cu tariful orientativ cerut de creator.</span> : null}
      </div>

      {error ? (
        <div className={styles.error} role="alert">
          <span>{error}</span>
          <button type="button" className={styles.btn} onClick={() => setReloadKey((k) => k + 1)}>
            Reîncearcă
          </button>
        </div>
      ) : !data && loading ? (
        <div className={styles.grid} aria-busy="true">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className={styles.skeleton} />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className={styles.empty}>
          <UserRound size={28} aria-hidden="true" />
          <strong>Nu am găsit creatori pentru aceste filtre.</strong>
          <span>Încearcă o categorie mai largă sau elimină câteva filtre.</span>
          {count ? (
            <button type="button" className={styles.btn} onClick={reset}>
              Resetează filtrele
            </button>
          ) : null}
        </div>
      ) : (
        <ul className={styles.grid} aria-busy={loading ? "true" : "false"} style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {items.map((c) => (
            <li key={c.slug} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <CreatorCard creator={c} from={`${location.pathname}${location.search}`} />
              {c.collabTypes?.some((t) => t.value === "products") ? (
                <Link className={styles.btnPrimary} to={COLLAB_PATHS.propose(c.slug)} data-propose={c.slug}>
                  Propune o colaborare
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {data && data.pages > 1 && !error ? (
        <nav className={styles.pagination} aria-label="Paginare creatori">
          <button type="button" className={styles.pageBtn} disabled={filters.page <= 1} onClick={() => goToPage(filters.page - 1)} aria-label="Pagina anterioară">
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          {pageItems(filters.page, data.pages).map((p, i) =>
            p === "…" ? (
              <span key={`e${i}`} className={styles.ellipsis}>
                …
              </span>
            ) : (
              <button key={p} type="button" className={styles.pageBtn} aria-current={p === filters.page ? "page" : undefined} onClick={() => goToPage(p)}>
                {p}
              </button>
            )
          )}
          <button type="button" className={styles.pageBtn} disabled={filters.page >= data.pages} onClick={() => goToPage(filters.page + 1)} aria-label="Pagina următoare">
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </nav>
      ) : null}
    </main>
  );
}

function CreatorCard({ creator, from }) {
  const price = priceText(creator.price);
  const categories = creator.categories || [];
  const shownCategories = categories.slice(0, 3);
  return (
    <Link className={styles.card} to={catalogProfilePath(creator.slug)} state={{ from }} style={{ flex: 1 }}>
      <div className={styles.cardHead}>
        {creator.avatarUrl ? (
          <img className={styles.avatar} src={creator.avatarUrl} alt="" loading="lazy" width={56} height={56} />
        ) : (
          <span className={cx(styles.avatar, styles.avatarPlaceholder)} aria-hidden="true">
            <UserRound size={24} />
          </span>
        )}
        <div style={{ minWidth: 0 }}>
          <h3 className={styles.cardName}>{creator.displayName}</h3>
          {creator.city ? (
            <span className={styles.meta}>
              <MapPin size={13} aria-hidden="true" /> {creator.city}
            </span>
          ) : null}
        </div>
      </div>

      {creator.niches?.length ? (
        <div className={styles.chips} aria-label="Nișe de conținut">
          {creator.niches.map((n) => (
            <span key={n.value} className={styles.chip}>
              {n.label}
            </span>
          ))}
        </div>
      ) : null}

      {creator.socials?.length ? (
        <div>
          <p className={styles.sectionLabel}>Platforme</p>
          <ul className={styles.socialList}>
            {creator.socials.map((s) => (
              <li key={s.platform}>
                <span>
                  <strong>{s.label}</strong>
                </span>
                <span>{followersText(s.followersDeclared) || "-"}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {categories.length ? (
        <div>
          <p className={styles.sectionLabel}>Categorii promovate</p>
          <div className={styles.chips}>
            {shownCategories.map((c) => (
              <span key={c.value} className={styles.chip}>
                {c.label}
                {c.partial ? " (parțial)" : ""}
              </span>
            ))}
            {categories.length > shownCategories.length ? <span className={styles.chip}>+{categories.length - shownCategories.length}</span> : null}
          </div>
        </div>
      ) : null}

      {creator.collabTypes?.length ? (
        <div className={styles.chips} aria-label="Colaborări acceptate">
          {creator.collabTypes.map((t) => (
            <span key={t.value} className={cx(styles.chip, styles.chipAccent)}>
              {t.value === "products" ? "Acceptă produse" : "Acceptă colaborări plătite"}
            </span>
          ))}
        </div>
      ) : null}

      {creator.offersCount ? (
        <span className={styles.meta}>
          {creator.offersCount === 1 ? "1 ofertă de promovare" : `${creator.offersCount} oferte de promovare`}
        </span>
      ) : null}

      {price ? (
        <div className={styles.price}>
          <span className={styles.priceLabel}>{price.label}</span>
          <span className={styles.priceAmount}>{price.amount}</span>
          <span className={styles.priceNote}>Orientativ, nu este ofertă finală.</span>
        </div>
      ) : (
        <span className={styles.noPrice}>{creator.collabTypes?.some((t) => t.value === "paid") ? "Tarif orientativ nedeclarat" : ""}</span>
      )}
    </Link>
  );
}
