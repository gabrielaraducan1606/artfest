// src/pages/Admin/AdminMarketplace/AdminMarketplacePage.jsx
//
// Admin „Marketplace și magazine”: eligibilitatea marketplace PER MAGAZIN (eligibil / exclusiv independent /
// în evaluare), domeniul de activitate declarat și confirmat, abonament, publicarea magazinului independent,
// domenii proprii. Schimbările: doar Admin, cu motiv obligatoriu și istoric.
// Backend: backend/src/routes/adminMarketplaceRoutes.js (doar ADMIN).

import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { X } from "lucide-react";
import { api } from "../../../lib/api";
import StoreCategoriesManager from "../../../features/storeCategories/StoreCategoriesManager.jsx";
import base from "../AdminPlanServices/AdminPlanServices.module.css";
import own from "../AdminDomains/AdminDomains.module.css";
import {
  ACTION_LABELS,
  DECLARED_LABELS,
  DOMAIN_LABELS,
  REASON_MIN,
  SERVICE_STATUS_LABELS,
  STATUS_HELP,
  STATUS_LABELS,
  STATUS_TONES,
  buildQuery,
  changeConsequences,
  errorText,
  formatDateTime,
  mixedVendorIds,
  publicationLabel,
  subscriptionLabel,
  validateStatusChange,
  valueLabel,
} from "./adminMarketplaceView.js";

const styles = { ...base, ...own };
const BASE = "/api/admin/marketplace";
const EMPTY_QUERY = { q: "", status: "", domain: "", confirmed: "", mixed: "", published: "", serviceStatus: "", page: 1 };

const Pill = ({ tone, children }) => (
  <span className={styles.pill} data-tone={tone || ""}>
    {children}
  </span>
);

export default function AdminMarketplacePage() {
  const [query, setQuery] = useState(EMPTY_QUERY);
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const [meta, setMeta] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [openStore, setOpenStore] = useState(null);
  const [openVendor, setOpenVendor] = useState(null);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  useEffect(() => {
    api(`${BASE}/meta`)
      .then(setMeta)
      .catch((e) => setError(errorText(e, "Pagina nu a putut fi încărcată.")));
  }, []);

  useEffect(() => {
    if (meta && !meta.available) return undefined;
    let alive = true;
    setError("");
    api(`${BASE}/stores${buildQuery(query)}`)
      .then((r) => alive && setList(r))
      .catch((e) => alive && setError(errorText(e, "Lista nu a putut fi încărcată.")));
    return () => {
      alive = false;
    };
  }, [query, reloadKey, meta]);

  const set = (key) => (value) => setQuery((q) => ({ ...q, [key]: value, page: 1 }));
  const mixed = mixedVendorIds(list?.items || []);

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.h1}>Marketplace și magazine</h1>
          <p className={styles.muted}>
            Ce magazine apar în Artfest Marketplace. Eligibilitatea se stabilește per magazin: un furnizor poate avea magazine în marketplace și
            magazine exclusiv independente. Domeniile proprii: <Link to="/admin/domains">Administrare domenii</Link>.
          </p>
        </div>
      </header>

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {meta && !meta.available && (
        <p className={styles.notice} role="status">
          Eligibilitatea marketplace nu este încă activă: migrația bazei de date nu este aplicată. Până atunci, toate magazinele se comportă ca azi.
        </p>
      )}

      <section className={styles.card} aria-labelledby="mk-list">
        <div className={styles.cardHead}>
          <h2 id="mk-list" className={styles.h2}>
            Magazine {list ? `(${list.total})` : ""}
          </h2>
          <button type="button" className={styles.btn} onClick={() => setQuery(EMPTY_QUERY)}>
            Resetează filtrele
          </button>
        </div>
        <div className={styles.filters}>
          <label className={styles.field}>
            Caută
            <input type="search" value={query.q} placeholder="furnizor, email, magazin" onChange={(e) => set("q")(e.target.value)} />
          </label>
          <label className={styles.field}>
            Eligibilitate
            <select value={query.status} onChange={(e) => set("status")(e.target.value)}>
              <option value="">Toate</option>
              {Object.entries(STATUS_LABELS).map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            Domeniu înregistrat
            <select value={query.domain} onChange={(e) => set("domain")(e.target.value)}>
              <option value="">Toate</option>
              {Object.entries(DOMAIN_LABELS).map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            Domeniu confirmat de Admin
            <select value={query.confirmed} onChange={(e) => set("confirmed")(e.target.value)}>
              <option value="">Oricare</option>
              <option value="yes">Confirmat</option>
              <option value="no">Neconfirmat</option>
            </select>
          </label>
          <label className={styles.field}>
            Furnizori
            <select value={query.mixed} onChange={(e) => set("mixed")(e.target.value)}>
              <option value="">Toți</option>
              <option value="yes">Cu magazine mixte</option>
            </select>
          </label>
          <label className={styles.field}>
            Magazin independent
            <select value={query.published} onChange={(e) => set("published")(e.target.value)}>
              <option value="">Oricare</option>
              <option value="yes">Publicat</option>
              <option value="no">Nepublicat / inexistent</option>
            </select>
          </label>
          <label className={styles.field}>
            Stare magazin
            <select value={query.serviceStatus} onChange={(e) => set("serviceStatus")(e.target.value)}>
              <option value="">Oricare</option>
              {Object.entries(SERVICE_STATUS_LABELS).map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>

        {meta && !meta.available ? null : !list ? (
          <p className={styles.muted}>Se încarcă…</p>
        ) : list.items.length === 0 ? (
          <p className={styles.muted}>Niciun magazin pentru filtrele alese.</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Magazin</th>
                  <th>Furnizor</th>
                  <th>Domeniu de activitate</th>
                  <th>Eligibilitate</th>
                  <th>Abonament / publicare</th>
                  <th>
                    <span className={styles.srOnly}>Acțiuni</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((it) => (
                  <tr key={it.serviceId}>
                    <td data-label="Magazin">
                      <strong>{it.storeName}</strong>
                      <span className={styles.sub}>
                        {SERVICE_STATUS_LABELS[it.serviceStatus] || it.serviceStatus} · {it.productsCount} produse
                      </span>
                      {it.domains.length > 0 && <span className={styles.sub}>{it.domains.map((d) => d.hostname).join(", ")}</span>}
                    </td>
                    <td data-label="Furnizor">
                      {it.vendor.name || "—"}
                      <span className={styles.sub}>
                        {it.vendor.storesCount} {it.vendor.storesCount === 1 ? "magazin" : "magazine"}
                        {mixed.has(it.vendor.id) ? " · magazine mixte" : ""}
                      </span>
                    </td>
                    <td data-label="Domeniu de activitate">
                      {DOMAIN_LABELS[it.vendor.activityDomain] || it.vendor.activityDomain}
                      <span className={styles.sub}>
                        {it.vendor.activityDomainConfirmedAt ? `confirmat ${formatDateTime(it.vendor.activityDomainConfirmedAt)}` : "neconfirmat de Admin"}
                      </span>
                      <span className={styles.sub}>declarat: {DECLARED_LABELS[it.vendor.declaredDomain] || "—"}</span>
                    </td>
                    <td data-label="Eligibilitate">
                      <Pill tone={STATUS_TONES[it.marketplaceStatus]}>{STATUS_LABELS[it.marketplaceStatus] || it.marketplaceStatus}</Pill>
                      {it.marketplaceStatusChangedAt && <span className={styles.sub}>din {formatDateTime(it.marketplaceStatusChangedAt)}</span>}
                    </td>
                    <td data-label="Abonament / publicare">
                      {subscriptionLabel(it.vendor.subscription)}
                      <span className={styles.sub}>{publicationLabel(it.independentStore)}</span>
                    </td>
                    <td>
                      <span className={styles.actions}>
                        <button type="button" className={styles.btn} onClick={() => setOpenStore(it)}>
                          Magazin
                        </button>
                        <button type="button" className={styles.btn} onClick={() => setOpenVendor(it)}>
                          Furnizor
                        </button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list && list.total > list.limit && (
          <div className={styles.pager}>
            <span>
              Pagina {list.page} din {Math.ceil(list.total / list.limit)}
            </span>
            <span className={styles.actions}>
              <button type="button" className={styles.btn} disabled={list.page <= 1} onClick={() => setQuery((q) => ({ ...q, page: q.page - 1 }))}>
                Înapoi
              </button>
              <button type="button" className={styles.btn} disabled={list.page * list.limit >= list.total} onClick={() => setQuery((q) => ({ ...q, page: q.page + 1 }))}>
                Înainte
              </button>
            </span>
          </div>
        )}
      </section>

      {openStore && (
        <StoreDrawer
          item={openStore}
          onClose={() => setOpenStore(null)}
          onChanged={() => {
            setOpenStore(null);
            reload();
          }}
        />
      )}
      {openVendor && (
        <VendorDrawer
          item={openVendor}
          onClose={() => setOpenVendor(null)}
          onChanged={() => {
            setOpenVendor(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

function Drawer({ title, subtitle, onClose, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    ref.current?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className={styles.backdrop} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className={styles.drawer} role="dialog" aria-modal="true" aria-label={title} ref={ref} tabIndex={-1}>
        <div className={styles.drawerHead}>
          <div>
            <h2 className={styles.h2}>{title}</h2>
            {subtitle}
          </div>
          <button type="button" className={styles.btn} onClick={onClose} aria-label="Închide">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {children}
      </aside>
    </div>
  );
}

function History({ url }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api(url)
      .then((r) => setItems(r.items || []))
      .catch((e) => setError(errorText(e, "Istoricul nu a putut fi încărcat.")));
  }, [url]);
  return (
    <section className={styles.card} aria-labelledby="mk-history">
      <h3 id="mk-history" className={styles.h2}>
        Istoric
      </h3>
      {error ? (
        <p className={styles.error}>{error}</p>
      ) : !items ? (
        <p className={styles.muted}>Se încarcă…</p>
      ) : items.length === 0 ? (
        <p className={styles.muted}>Nicio schimbare înregistrată.</p>
      ) : (
        <ul className={styles.timeline}>
          {items.map((ev) => (
            <li key={ev.id}>
              <strong>{ACTION_LABELS[ev.action] || ev.action}</strong>
              <span>
                {ev.fromValue || ev.toValue ? `${valueLabel(ev.fromValue)} → ${valueLabel(ev.toValue)}` : null}
                {ev.details?.count ? ` · ${ev.details.count} produse` : ""}
              </span>
              <span className={styles.muted}>{ev.reason}</span>
              <span className={styles.hint}>
                {formatDateTime(ev.createdAt)} · {ev.actorRole === "ADMIN" ? "Admin" : "Furnizor"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function StoreDrawer({ item, onClose, onChanged }) {
  const [next, setNext] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const consequences = changeConsequences(item.marketplaceStatus, next);

  const submit = async (e) => {
    e.preventDefault();
    const found = validateStatusChange({ current: item.marketplaceStatus, next, reason });
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setError("");
    try {
      await api(`${BASE}/stores/${encodeURIComponent(item.serviceId)}/status`, { method: "POST", body: { status: next, reason } });
      onChanged();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Drawer
      title={item.storeName}
      subtitle={
        <span className={styles.sub}>
          {item.vendor.name} · <Pill tone={STATUS_TONES[item.marketplaceStatus]}>{STATUS_LABELS[item.marketplaceStatus]}</Pill>
        </span>
      }
      onClose={onClose}
    >
      <p className={styles.notice}>{STATUS_HELP[item.marketplaceStatus]}</p>
      <form className={styles.card} onSubmit={submit} noValidate aria-labelledby="mk-change">
        <h3 id="mk-change" className={styles.h2}>
          Schimbă eligibilitatea
        </h3>
        <label className={styles.field}>
          Status nou
          <select value={next} onChange={(e) => setNext(e.target.value)} aria-invalid={Boolean(errors.status)}>
            <option value="">Alege…</option>
            {Object.entries(STATUS_LABELS).map(([k, l]) => (
              <option key={k} value={k} disabled={k === item.marketplaceStatus}>
                {l}
              </option>
            ))}
          </select>
          {errors.status && <span className={styles.fieldError}>{errors.status}</span>}
        </label>
        <label className={styles.field}>
          Motiv (obligatoriu, minimum {REASON_MIN} caractere)
          <textarea rows={3} value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} aria-invalid={Boolean(errors.reason)} />
          {errors.reason && <span className={styles.fieldError}>{errors.reason}</span>}
        </label>
        {consequences.length > 0 && (
          <ul className={styles.steps}>
            {consequences.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy}>
            {busy ? "Se salvează…" : "Salvează schimbarea"}
          </button>
          <button type="button" className={styles.btn} onClick={onClose}>
            Renunță
          </button>
        </div>
      </form>
      <StoreDomainForm item={item} onChanged={onChanged} />
      <History url={`${BASE}/stores/${encodeURIComponent(item.serviceId)}/events`} />
      {/* corectura Admin a categoriilor individuale ale magazinului (independentă de eligibilitate și de plan) */}
      <details className={styles.card}>
        <summary className={styles.h2}>Categoriile individuale ale magazinului</summary>
        <StoreCategoriesManager serviceId={item.serviceId} admin />
      </details>
    </Drawer>
  );
}

function VendorDrawer({ item, onClose, onChanged }) {
  const v = item.vendor;
  const [next, setNext] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e) => {
    e.preventDefault();
    const found = {};
    if (!DOMAIN_LABELS[next]) found.domain = "Alege domeniul.";
    if (reason.replace(/\s+/g, " ").trim().length < REASON_MIN) found.reason = `Scrie motivul (minimum ${REASON_MIN} caractere).`;
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setError("");
    try {
      await api(`${BASE}/vendors/${encodeURIComponent(v.id)}/activity-domain`, { method: "POST", body: { domain: next, reason } });
      onChanged();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Drawer title={v.name || "Furnizor"} subtitle={<span className={styles.sub}>{v.email || ""}</span>} onClose={onClose}>
      <dl className={styles.facts}>
        <dt>Declarat în onboarding</dt>
        <dd>{DECLARED_LABELS[v.declaredDomain] || "—"}</dd>
        <dt>Domeniu înregistrat</dt>
        <dd>{DOMAIN_LABELS[v.activityDomain] || v.activityDomain}</dd>
        <dt>Confirmat de Admin</dt>
        <dd>{v.activityDomainConfirmedAt ? formatDateTime(v.activityDomainConfirmedAt) : "Nu"}</dd>
        <dt>Abonament</dt>
        <dd>{subscriptionLabel(v.subscription)}</dd>
      </dl>
      <p className={styles.notice}>
        Domeniul de activitate stabilește doar domeniul implicit al magazinelor NOI („Alt domeniu” → exclusiv independent). Magazinele existente își
        păstrează domeniul de până acum; se schimbă separat, din fișa fiecărui magazin.
      </p>
      <form className={styles.card} onSubmit={submit} noValidate aria-labelledby="mk-domain">
        <h3 id="mk-domain" className={styles.h2}>
          Confirmă / schimbă domeniul de activitate
        </h3>
        <label className={styles.field}>
          Domeniu
          <select value={next} onChange={(e) => setNext(e.target.value)} aria-invalid={Boolean(errors.domain)}>
            <option value="">Alege…</option>
            {Object.entries(DOMAIN_LABELS).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
          {errors.domain && <span className={styles.fieldError}>{errors.domain}</span>}
        </label>
        <label className={styles.field}>
          Motiv (obligatoriu, minimum {REASON_MIN} caractere)
          <textarea rows={3} value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} aria-invalid={Boolean(errors.reason)} />
          {errors.reason && <span className={styles.fieldError}>{errors.reason}</span>}
        </label>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy}>
            {busy ? "Se salvează…" : "Salvează"}
          </button>
          <button type="button" className={styles.btn} onClick={onClose}>
            Renunță
          </button>
        </div>
      </form>
      <History url={`${BASE}/vendors/${encodeURIComponent(v.id)}/events`} />
    </Drawer>
  );
}

/**
 * Domeniul de activitate AL MAGAZINULUI (clasificarea per magazin). „Ca al contului” = fără valoare proprie.
 * „Alt domeniu” scoate magazinul din marketplace (în aceeași operațiune); revenirea la handmade NU îl readuce
 * automat: statusul se schimbă separat, mai sus. Celelalte magazine ale furnizorului nu sunt atinse.
 */
function StoreDomainForm({ item, onChanged }) {
  const [next, setNext] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const current = item.storeActivityDomain || "INHERIT";
  const options = { INHERIT: `Ca al contului (${DOMAIN_LABELS[item.vendor?.activityDomain] || "—"})`, ...DOMAIN_LABELS };

  if (!item.storeActivityDomainAvailable) {
    return (
      <p className={styles.notice}>
        Domeniul efectiv al magazinului: {DOMAIN_LABELS[item.effectiveActivityDomain] || "—"} (al contului). Clasificarea per magazin devine
        disponibilă după aplicarea migrației 20261224120000_store_activity_domain.
      </p>
    );
  }

  const submit = async (e) => {
    e.preventDefault();
    const found = {};
    if (!options[next] || next === current) found.domain = "Alege un domeniu diferit de cel actual.";
    if (reason.replace(/\s+/g, " ").trim().length < REASON_MIN) found.reason = `Scrie motivul (minimum ${REASON_MIN} caractere).`;
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setError("");
    try {
      await api(`${BASE}/stores/${encodeURIComponent(item.serviceId)}/activity-domain`, { method: "POST", body: { domain: next, reason } });
      onChanged();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  const leavesMarketplace = (next === "OTHER" || (next === "INHERIT" && item.vendor?.activityDomain === "OTHER")) && item.marketplaceStatus !== "INDEPENDENT_ONLY";
  return (
    <form className={styles.card} onSubmit={submit} noValidate aria-labelledby="mk-store-domain">
      <h3 id="mk-store-domain" className={styles.h2}>
        Domeniul de activitate al magazinului
      </h3>
      <p className={styles.sub}>
        Actual: {options[current]} · efectiv: {DOMAIN_LABELS[item.effectiveActivityDomain] || "—"}
      </p>
      <label className={styles.field}>
        Domeniu nou
        <select value={next} onChange={(e) => setNext(e.target.value)} aria-invalid={Boolean(errors.domain)}>
          <option value="">Alege…</option>
          {Object.entries(options).map(([k, l]) => (
            <option key={k} value={k} disabled={k === current}>
              {l}
            </option>
          ))}
        </select>
        {errors.domain && <span className={styles.fieldError}>{errors.domain}</span>}
      </label>
      {leavesMarketplace && (
        <p className={styles.notice}>Magazinul va ieși din marketplace (exclusiv independent). Celelalte magazine ale furnizorului nu se schimbă.</p>
      )}
      <label className={styles.field}>
        Motiv (obligatoriu, minimum {REASON_MIN} caractere)
        <textarea rows={3} value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} aria-invalid={Boolean(errors.reason)} />
        {errors.reason && <span className={styles.fieldError}>{errors.reason}</span>}
      </label>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <div className={styles.actions}>
        <button type="submit" className={styles.primary} disabled={busy}>
          {busy ? "Se salvează…" : "Salvează domeniul"}
        </button>
      </div>
    </form>
  );
}
