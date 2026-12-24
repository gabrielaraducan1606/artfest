// src/features/creators/collabs/ProposeCollabPage.jsx
//
// Artfest Creators 2a - „Propune o colaborare” (vânzător): /vendor/influenceri/:slug/colaborare.
// Doar în schimbul produselor. Produsele se aleg din magazinele proprii (serverul verifică din nou).
// Cheia requestKey e fixă pe durata formularului: dublu-clic / retry => aceeași cerere.

import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Check, ChevronLeft, Info, Search, UserRound, X } from "lucide-react";

import { api } from "../../../lib/api";
import { fieldErrors, formatLei, friendlyError } from "../creatorsLogic.js";
import { CATALOG_API } from "../vendor/creatorsCatalogLogic.js";
import { COLLAB_PATHS, VENDOR_COLLAB_API, newRequestKey, publishDateBounds, validateProposal } from "./collabLogic.js";
import styles from "./Collabs.module.css";

const cx = (...xs) => xs.filter(Boolean).join(" ");

export default function ProposeCollabPage() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const [requestKey] = useState(() => newRequestKey());
  const [creator, setCreator] = useState(null);
  const [options, setOptions] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [notFound, setNotFound] = useState(false);

  const [form, setForm] = useState({ productIds: [], formats: [], otherFormat: "", brief: "", notes: "", publishBy: "" });
  const [picked, setPicked] = useState([]); // [{ id, title, imageUrl, priceCents }]
  const [errors, setErrors] = useState({});
  const [error, setError] = useState("");
  const [existingId, setExistingId] = useState(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  useEffect(() => {
    let alive = true;
    Promise.all([api(`${CATALOG_API}/${encodeURIComponent(slug || "")}`), api(`${VENDOR_COLLAB_API}/options`)])
      .then(([profileRes, opts]) => {
        if (!alive) return;
        setCreator(profileRes.profile);
        setOptions(opts);
      })
      .catch((e) => {
        if (!alive) return;
        if (e?.status === 404) setNotFound(true);
        else setLoadError(friendlyError(e, "Nu am putut încărca formularul."));
      });
    return () => {
      alive = false;
    };
  }, [slug]);

  const limits = options?.limits || {};
  const bounds = publishDateBounds(limits);
  const set = (key, value) => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };
  const toggleFormat = (value) => set("formats", form.formats.includes(value) ? form.formats.filter((f) => f !== value) : [...form.formats, value]);
  const toggleProduct = (p) => {
    const on = form.productIds.includes(p.id);
    if (!on && form.productIds.length >= (limits.productsMax || 10)) {
      setErrors((e) => ({ ...e, productIds: `Poți propune cel mult ${limits.productsMax || 10} produse.` }));
      return;
    }
    set("productIds", on ? form.productIds.filter((id) => id !== p.id) : [...form.productIds, p.id]);
    setPicked((list) => (on ? list.filter((x) => x.id !== p.id) : [...list, p]));
  };

  async function submit(e) {
    e.preventDefault();
    if (submitting.current) return;
    const local = validateProposal(form, limits);
    setErrors(local);
    setError("");
    setExistingId(null);
    if (Object.keys(local).length) {
      document.querySelector(`[data-field="${Object.keys(local)[0]}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    submitting.current = true;
    setBusy(true);
    try {
      const res = await api(VENDOR_COLLAB_API, {
        method: "POST",
        body: {
          creatorSlug: slug,
          requestKey,
          productIds: form.productIds,
          formats: form.formats,
          otherFormat: form.formats.includes("OTHER") ? form.otherFormat.trim() : null,
          brief: form.brief.trim(),
          notes: form.notes.trim() || null,
          publishBy: form.publishBy,
        },
      });
      navigate(COLLAB_PATHS.vendor(res.collaboration.id), { replace: true, state: { created: true } });
    } catch (err) {
      const fields = fieldErrors(err);
      setErrors(fields);
      if (err?.data?.collaborationId) setExistingId(err.data.collaborationId);
      if (!Object.keys(fields).length || fields.requestKey || fields.creatorSlug) setError(fields.creatorSlug || fields.requestKey || friendlyError(err, "Cererea nu a fost trimisă. Încearcă din nou."));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const back = (
    <Link to={`/vendor/influenceri/${encodeURIComponent(slug || "")}`} className={styles.backLink}>
      <ChevronLeft size={16} aria-hidden="true" /> Înapoi la profil
    </Link>
  );

  if (notFound || loadError) {
    return (
      <main className={styles.page}>
        {back}
        <div className={notFound ? styles.empty : styles.alert} style={{ marginTop: 12 }} role={notFound ? undefined : "alert"}>
          <strong>{notFound ? "Profilul nu există sau nu mai este disponibil." : loadError}</strong>
          <Link className={styles.btn} to="/vendor/influenceri">
            Vezi toți creatorii
          </Link>
        </div>
      </main>
    );
  }
  if (!creator || !options) {
    return (
      <main className={styles.page} aria-busy="true">
        {back}
        <div className={styles.skeleton} style={{ marginTop: 12, height: 90 }} />
        <div className={styles.skeleton} style={{ marginTop: 12, height: 320 }} />
      </main>
    );
  }

  const acceptsProducts = creator.collabTypes?.some((t) => t.value === "products");

  return (
    <main className={styles.page}>
      {back}
      <h1 className={styles.title}>Propune o colaborare</h1>
      <p className={styles.subtitle}>În schimbul produselor din magazinul tău. Influencerul poate accepta, refuza sau cere clarificări.</p>

      <section className={styles.panel} aria-label="Influencerul selectat" style={{ marginBottom: 14 }}>
        <div className={styles.party}>
          {creator.avatarUrl ? (
            <img className={styles.avatar} src={creator.avatarUrl} alt="" width={52} height={52} style={{ width: 52, height: 52 }} />
          ) : (
            <span className={cx(styles.avatar, styles.avatarPlaceholder)} aria-hidden="true">
              <UserRound size={22} />
            </span>
          )}
          <div style={{ minWidth: 0 }}>
            <strong data-selected-creator>{creator.displayName}</strong>
            <div className={cx(styles.small, styles.muted)}>{[creator.city, ...(creator.niches || []).map((n) => n.label)].filter(Boolean).join(" · ")}</div>
          </div>
        </div>
      </section>

      {!acceptsProducts ? (
        <div className={styles.empty}>
          <strong>Acest creator nu acceptă momentan colaborări în schimbul produselor.</strong>
          <Link className={styles.btn} to="/vendor/influenceri?colaborare=produse">
            Vezi creatorii care acceptă produse
          </Link>
        </div>
      ) : (
        <form className={styles.form} onSubmit={submit} noValidate data-propose-form>
          <p className={styles.notice}>
            <Info size={16} aria-hidden="true" style={{ flex: "0 0 auto", marginTop: 1 }} />
            <span>
              Colaborare în schimbul produselor: fără plată și fără comision Artfest. Transportul produselor este suportat de tine. Nu se creează comenzi, facturi sau AWB.
            </span>
          </p>

          <ProductPicker selected={form.productIds} picked={picked} onToggle={toggleProduct} error={errors.productIds} max={limits.productsMax || 10} />

          <fieldset className={styles.panel} data-field="formats" style={{ margin: 0 }}>
            <legend className={styles.label} style={{ padding: "0 4px" }}>
              Tipul promovării dorite
            </legend>
            <div className={styles.checks}>
              {options.formats.map((f) => {
                const on = form.formats.includes(f.value);
                return (
                  <label key={f.value} className={cx(styles.check, on && styles.checkOn)}>
                    <input type="checkbox" checked={on} onChange={() => toggleFormat(f.value)} />
                    {f.label}
                  </label>
                );
              })}
            </div>
            {errors.formats ? <p className={styles.fieldError}>{errors.formats}</p> : null}
            {form.formats.includes("OTHER") ? (
              <div className={styles.field} data-field="otherFormat">
                <label className={styles.label} htmlFor="collab-other">
                  Ce format?
                </label>
                <input id="collab-other" className={cx(styles.input, errors.otherFormat && styles.invalid)} maxLength={limits.otherFormatMax || 120} value={form.otherFormat} onChange={(e) => set("otherFormat", e.target.value)} aria-invalid={Boolean(errors.otherFormat)} />
                {errors.otherFormat ? <p className={styles.fieldError}>{errors.otherFormat}</p> : null}
              </div>
            ) : null}
          </fieldset>

          <div className={styles.panel}>
            <div className={styles.field} data-field="brief">
              <label className={styles.label} htmlFor="collab-brief">
                Descrierea colaborării și așteptările tale
              </label>
              <textarea
                id="collab-brief"
                className={cx(styles.textarea, errors.brief && styles.invalid)}
                maxLength={limits.briefMax || 3000}
                value={form.brief}
                onChange={(e) => set("brief", e.target.value)}
                placeholder="Ex.: un Reel care arată produsul folosit acasă, cu menționarea magazinului și linkul în story."
                aria-invalid={Boolean(errors.brief)}
                aria-describedby="collab-brief-hint"
              />
              <span id="collab-brief-hint" className={styles.hint}>
                {form.brief.trim().length}/{limits.briefMax || 3000} · minimum {limits.briefMin || 30} de caractere
              </span>
              {errors.brief ? <p className={styles.fieldError}>{errors.brief}</p> : null}
            </div>

            <div className={styles.field} data-field="publishBy">
              <label className={styles.label} htmlFor="collab-date">
                Termen orientativ pentru publicare
              </label>
              <input id="collab-date" type="date" className={cx(styles.input, errors.publishBy && styles.invalid)} min={bounds.min} max={bounds.max} value={form.publishBy} onChange={(e) => set("publishBy", e.target.value)} aria-invalid={Boolean(errors.publishBy)} style={{ maxWidth: 240 }} />
              {errors.publishBy ? <p className={styles.fieldError}>{errors.publishBy}</p> : null}
            </div>

            <div className={styles.field} data-field="notes">
              <label className={styles.label} htmlFor="collab-notes">
                Observații (opțional)
              </label>
              <textarea id="collab-notes" className={cx(styles.textarea, errors.notes && styles.invalid)} style={{ minHeight: 80 }} maxLength={limits.notesMax || 1000} value={form.notes} onChange={(e) => set("notes", e.target.value)} />
              <span className={styles.hint}>Nu include adresa, telefonul sau alte date personale.</span>
              {errors.notes ? <p className={styles.fieldError}>{errors.notes}</p> : null}
            </div>
          </div>

          {error ? (
            <p className={styles.alert} role="alert">
              {error}{" "}
              {existingId ? (
                <Link to={COLLAB_PATHS.vendor(existingId)} style={{ color: "inherit", fontWeight: 600 }}>
                  Vezi cererea existentă
                </Link>
              ) : null}
            </p>
          ) : null}

          <div className={styles.formFooter}>
            <Link className={styles.btnGhost} to={`/vendor/influenceri/${encodeURIComponent(slug || "")}`}>
              Renunță
            </Link>
            <button type="submit" className={styles.btnPrimary} disabled={busy} data-submit>
              {busy ? "Se trimite…" : "Trimite cererea"}
            </button>
          </div>
        </form>
      )}
    </main>
  );
}

function ProductPicker({ selected, picked, onToggle, error, max }) {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (page > 1) params.set("page", String(page));
    api(`${VENDOR_COLLAB_API}/products?${params}`)
      .then((res) => alive && (setData(res), setLoadError("")))
      .catch((e) => alive && setLoadError(friendlyError(e, "Nu am putut încărca produsele.")))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [query, page]);

  const search = (e) => {
    e.preventDefault();
    setPage(1);
    setQuery(q.trim());
  };

  return (
    <section className={styles.panel} data-field="productIds" aria-labelledby="pick-title">
      <div>
        <h2 id="pick-title" className={styles.label} style={{ margin: 0 }}>
          Produse propuse ({selected.length}/{max})
        </h2>
        <span className={styles.hint}>Doar produsele active și publicate din magazinele tale.</span>
      </div>

      {picked.length ? (
        <div className={styles.selectedRow} aria-label="Produse alese">
          {picked.map((p) => (
            <span key={p.id} className={styles.selectedChip}>
              <span>{p.title}</span>
              <button type="button" className={styles.chipRemove} onClick={() => onToggle(p)} aria-label={`Scoate ${p.title}`}>
                <X size={14} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <div className={styles.searchRow} role="search">
        <input
          className={styles.input}
          type="search"
          placeholder="Caută în produsele tale"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && search(e)}
          aria-label="Caută produse"
        />
        <button type="button" className={styles.btn} onClick={search} aria-label="Caută">
          <Search size={16} aria-hidden="true" />
        </button>
      </div>

      {loadError ? <p className={styles.alert}>{loadError}</p> : null}
      {loading && !data ? (
        <div className={styles.skeleton} style={{ height: 160 }} />
      ) : data?.items?.length ? (
        <div className={styles.picker} aria-busy={loading}>
          {data.items.map((p) => {
            const on = selected.includes(p.id);
            return (
              <button key={p.id} type="button" className={cx(styles.pick, on && styles.pickOn)} aria-pressed={on} onClick={() => onToggle(p)} data-product={p.id}>
                {p.imageUrl ? <img className={styles.productImg} src={p.imageUrl} alt="" loading="lazy" /> : <span className={styles.productImg} aria-hidden="true" />}
                {on ? (
                  <span className={styles.pickMark} aria-hidden="true">
                    <Check size={14} />
                  </span>
                ) : null}
                <span className={styles.productTitle}>{p.title}</span>
                {p.priceCents != null ? <span className={styles.muted}>{formatLei(p.priceCents)}</span> : null}
              </button>
            );
          })}
        </div>
      ) : (
        <div className={styles.empty}>{query ? "Niciun produs găsit." : "Nu ai produse publicate. Publică un produs ca să-l poți propune."}</div>
      )}

      {data && data.pages > 1 ? (
        <div className={styles.pager} style={{ marginTop: 0 }}>
          <button type="button" className={styles.btn} onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1 || loading}>
            Înapoi
          </button>
          <span className={styles.small}>
            {data.page} / {data.pages}
          </span>
          <button type="button" className={styles.btn} onClick={() => setPage((p) => p + 1)} disabled={page >= data.pages || loading}>
            Înainte
          </button>
        </div>
      ) : null}
      {error ? <p className={styles.fieldError}>{error}</p> : null}
    </section>
  );
}
