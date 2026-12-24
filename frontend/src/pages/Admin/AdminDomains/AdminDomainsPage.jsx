// src/pages/Admin/AdminDomains/AdminDomainsPage.jsx
//
// Admin „Administrare domenii”: solicitări -> domeniu confirmat -> achiziție manuală la RoTLD ->
// conectare tehnică (adaptor simulat până la activarea Vercel) -> publicare aprobată -> reînnoiri și costuri.
// Legături: „Abonamente furnizori” (fișa furnizorului) și „Întâlniri și programări”.
// Backend: backend/src/routes/adminDomainsRoutes.js (doar ADMIN). Nu cumpără și nu plătește nimic.

import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Copy, Plus, X } from "lucide-react";
import { api, buildApiUrl } from "../../../lib/api";
import base from "../AdminPlanServices/AdminPlanServices.module.css";
import own from "./AdminDomains.module.css";
import {
  DNS_CHECK_TONES,
  DNS_MODE_LABELS,
  DOCS_LABELS,
  DOCS_TONES,
  GROUP_OPTIONS,
  PAYMENT_OPTIONS,
  RENEWAL_LABELS,
  RENEWAL_TONES,
  SIM_SCENARIOS,
  STAGE_TONES,
  TECH_FIELD_LABELS,
  buildQuery,
  daysLeftLabel,
  emptyPurchaseForm,
  errorText,
  formatAmount,
  formatAmounts,
  formatDate,
  formatDateTime,
  newIdempotencyKey,
  newRequestPayload,
  periodPreset,
  purchasePayload,
  renewalPayload,
} from "./adminDomainsView.js";

const styles = { ...base, ...own };
const BASE = "/api/admin/domains";

const Pill = ({ tone, children }) => (
  <span className={styles.pill} data-tone={tone || ""}>
    {children}
  </span>
);

function Field({ label, error, children }) {
  return (
    <label className={styles.field}>
      {label}
      {children}
      {error ? <span className={styles.fieldError}>{error}</span> : null}
    </label>
  );
}

function CopyRow({ label, value }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className={styles.codeRow}>
      <span className={styles.codeLabel}>{label}</span>
      <span className={styles.code}>{value}</span>
      <button type="button" className={styles.btn} onClick={copy} aria-label={`Copiază ${label}: ${value}`}>
        <Copy size={14} aria-hidden="true" /> {copied ? "Copiat" : "Copiază"}
      </button>
    </div>
  );
}

/** Descărcare privată (cookie de sesiune), fără URL public. */
async function downloadPrivate(path, fallbackName) {
  const res = await fetch(buildApiUrl(path), { credentials: "include" });
  if (!res.ok) {
    let message = "Descărcarea nu a reușit.";
    try {
      message = (await res.json()).message || message;
    } catch {
      /* răspuns fără JSON */
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const match = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get("content-disposition") || "") || /filename="([^"]+)"/.exec(res.headers.get("content-disposition") || "");
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = match ? decodeURIComponent(match[1]) : fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* =========================================================================
   Pagina
========================================================================= */

export default function AdminDomainsPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "finance" ? "finance" : "domains";
  const setTab = (t) => {
    const next = new URLSearchParams(params);
    if (t === "finance") next.set("tab", "finance");
    else next.delete("tab");
    setParams(next, { replace: true });
  };

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.h1}>Administrare domenii</h1>
          <p className={styles.muted}>
            Domeniile proprii ale furnizorilor Pro și Business: solicitare, achiziție manuală la RoTLD, conectare, publicare, reînnoire și costuri.
            Legat de <Link to="/admin/vendor-subscriptions">Abonamente furnizori</Link> și <Link to="/admin/meetings">Întâlniri și programări</Link>.
          </p>
        </div>
        <button
          type="button"
          className={styles.primary}
          onClick={() => {
            const next = new URLSearchParams(params);
            next.delete("tab");
            next.delete("domain");
            next.delete("request");
            next.set("add", "1");
            setParams(next, { replace: true });
          }}
        >
          <Plus size={16} aria-hidden="true" /> Adaugă domeniu
        </button>
      </header>
      <div className={styles.tabs} role="tablist" aria-label="Secțiuni">
        <button type="button" role="tab" aria-selected={tab === "domains"} onClick={() => setTab("domains")}>
          Domenii
        </button>
        <button type="button" role="tab" aria-selected={tab === "finance"} onClick={() => setTab("finance")}>
          Evidență financiară
        </button>
      </div>
      {tab === "domains" ? <DomainsTab params={params} setParams={setParams} /> : <FinanceTab openDomain={(id) => setParams({ domain: id }, { replace: true })} />}
    </div>
  );
}

/* =========================================================================
   Lista + indicatori
========================================================================= */

function InfraBanner({ infra }) {
  if (!infra) return null;
  return (
    <div className={styles.infra} role="note">
      {infra.live ? (
        <>
          <strong>Integrare Vercel activă.</strong> Operațiunile modifică proiectul comun al magazinelor independente.
        </>
      ) : infra.simulationAllowed === false ? (
        <>
          <strong>Integrarea Vercel nu este configurată.</strong> Achizițiile și costurile se pot înregistra, dar conectarea și publicarea domeniilor sunt
          blocate până la configurarea integrării. Simularea nu este permisă în acest mediu
          {infra.simulationProblems?.length ? ` (${infra.simulationProblems.join("; ")})` : ""}.
        </>
      ) : (
        <>
          <strong>Mod simulare (doar local / test, bază DEV verificată).</strong> Conectarea folosește răspunsuri simulate: nimic nu se modifică în Vercel, DNS sau RoTLD. Fluxul și datele sunt
          reale (baza de date); la activarea integrării, domeniile noi folosesc Vercel.
        </>
      )}
    </div>
  );
}

function DomainsTab({ params, setParams }) {
  const [query, setQuery] = useState({ q: "", stage: "", group: "", vendorId: params.get("vendor") || "", page: 1 });
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const openDomain = params.get("domain");
  const openRequest = params.get("request");
  const adding = params.get("add") === "1";

  const open = (key, id) => {
    const next = new URLSearchParams(params);
    next.delete("domain");
    next.delete("request");
    next.delete("add");
    if (id) next.set(key, id);
    setParams(next, { replace: true });
  };

  useEffect(() => {
    let alive = true;
    setError("");
    api(`${BASE}${buildQuery(query)}`)
      .then((r) => alive && setList(r))
      .catch((e) => alive && setError(errorText(e, "Lista nu a putut fi încărcată.")));
    return () => {
      alive = false;
    };
  }, [query, reloadKey]);

  const set = (key) => (value) => setQuery((q) => ({ ...q, [key]: value, page: 1 }));
  const reload = () => setReloadKey((k) => k + 1);
  const ind = list?.indicators;
  const groupButton = (group, label, value, hint) => (
    <button type="button" className={styles.statButton} aria-pressed={query.group === group} onClick={() => set("group")(query.group === group ? "" : group)}>
      <div className={styles.stat}>
        <span className={styles.statLabel}>{label}</span>
        <strong className={styles.statValue}>{value ?? "—"}</strong>
        {hint ? <span className={styles.statHint}>{hint}</span> : null}
      </div>
    </button>
  );
  const stageButton = (stage, label, value) => (
    <button type="button" className={styles.statButton} aria-pressed={query.stage === stage} onClick={() => set("stage")(query.stage === stage ? "" : stage)}>
      <div className={styles.stat}>
        <span className={styles.statLabel}>{label}</span>
        <strong className={styles.statValue}>{value ?? "—"}</strong>
      </div>
    </button>
  );

  return (
    <>
      <InfraBanner infra={list?.infra} />
      {error && <p className={styles.error} role="alert">{error}</p>}

      <section className={styles.card} aria-labelledby="dom-overview">
        <h2 id="dom-overview" className={styles.h2}>Imagine de ansamblu</h2>
        <div className={styles.stats}>
          {stageButton("NEW", "Solicitări noi", list?.counts?.NEW)}
          {groupButton("to_contact", "De contactat", ind?.toContact, "fără discuție programată")}
          {stageButton("CONFIRMED", "Domenii confirmate", list?.counts?.CONFIRMED)}
          {stageButton("PURCHASED", "Achiziționate", list?.counts?.PURCHASED)}
          <div className={styles.stat}>
            <span className={styles.statLabel}>În configurare</span>
            <strong className={styles.statValue}>{ind?.inSetup ?? "—"}</strong>
          </div>
          {stageButton("ACTIVE", "Active", list?.counts?.ACTIVE)}
          {stageButton("SUSPENDED", "Suspendate", list?.counts?.SUSPENDED)}
          {groupButton("problems", "Probleme tehnice", ind?.problems)}
          {groupButton("expiring", "Expiră în 30 de zile", ind?.expiringSoon)}
          {stageButton("EXPIRED", "Expirate", list?.counts?.EXPIRED)}
          {groupButton("missing_docs", "Fără documente", ind?.missingDocs, "factură / dovadă plată")}
        </div>
      </section>

      <section className={styles.card} aria-labelledby="dom-list">
        <div className={styles.cardHead}>
          <h2 id="dom-list" className={styles.h2}>
            Solicitări și domenii {list ? `(${list.total})` : ""}
          </h2>
          {query.vendorId && (
            <button type="button" className={styles.btn} onClick={() => set("vendorId")("")}>
              Toți furnizorii
            </button>
          )}
        </div>
        <div className={styles.filters}>
          <label className={styles.field}>
            Caută
            <input type="search" value={query.q} placeholder="domeniu, furnizor, magazin" onChange={(e) => set("q")(e.target.value)} />
          </label>
          <label className={styles.field}>
            Etapă
            <select value={query.stage} onChange={(e) => set("stage")(e.target.value)}>
              <option value="">Toate etapele</option>
              {(list?.stages || []).map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label} {list?.counts?.[s.key] ? `(${list.counts[s.key]})` : ""}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            Grup
            <select value={query.group} onChange={(e) => set("group")(e.target.value)}>
              {GROUP_OPTIONS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>

        {!list ? (
          <p className={styles.muted}>Se încarcă…</p>
        ) : list.items.length === 0 ? (
          <p className={styles.muted}>Nicio solicitare sau domeniu pentru filtrele alese.</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Domeniu</th>
                  <th>Furnizor / magazin</th>
                  <th>Etapă</th>
                  <th>Expiră</th>
                  <th>Plan</th>
                  <th>
                    <span className={styles.srOnly}>Acțiuni</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((it) => {
                  const label = list.stages.find((s) => s.key === it.stage)?.label || it.stage;
                  return (
                    <tr key={`${it.kind}:${it.id}`}>
                      <td data-label="Domeniu">
                        <strong>{it.hostname || "—"}</strong>
                        {it.kind === "request" && <span className={styles.sub}>{it.hostname ? "propus / confirmat, neachiziționat" : "denumire nestabilită"}</span>}
                        {it.lastError && <span className={styles.sub}>{it.lastError}</span>}
                      </td>
                      <td data-label="Furnizor / magazin">
                        {it.vendorName}
                        <span className={styles.sub}>{it.storeName || "fără magazin asociat"}</span>
                      </td>
                      <td data-label="Etapă">
                        <Pill tone={STAGE_TONES[it.stage]}>{label}</Pill>
                        {it.needsContact && <span className={styles.sub}>de contactat</span>}
                        {it.nextMeetingAt && <span className={styles.sub}>discuție: {formatDateTime(it.nextMeetingAt)}</span>}
                        {it.missingDocs && <span className={styles.sub}>lipsesc documente</span>}
                      </td>
                      <td data-label="Expiră">
                        {it.expiresAt ? (
                          <>
                            {formatDate(it.expiresAt)}
                            <span className={styles.sub}>{daysLeftLabel(it.daysLeft)}</span>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td data-label="Plan">{it.planCode ? it.planCode.charAt(0).toUpperCase() + it.planCode.slice(1) : "—"}</td>
                      <td>
                        <button type="button" className={styles.btn} onClick={() => open(it.kind === "domain" ? "domain" : "request", it.id)}>
                          Deschide
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {list && list.total > list.pageSize && (
          <div className={styles.pager}>
            <span>
              Pagina {list.page} din {Math.ceil(list.total / list.pageSize)}
            </span>
            <span className={styles.actions}>
              <button type="button" className={styles.btn} disabled={list.page <= 1} onClick={() => setQuery((q) => ({ ...q, page: q.page - 1 }))}>
                Înapoi
              </button>
              <button type="button" className={styles.btn} disabled={list.page * list.pageSize >= list.total} onClick={() => setQuery((q) => ({ ...q, page: q.page + 1 }))}>
                Înainte
              </button>
            </span>
          </div>
        )}
      </section>

      {adding && (
        <AddDomainDrawer
          onClose={() => open(null)}
          onCreated={(requestId) => {
            reload();
            open("request", requestId);
          }}
        />
      )}
      {openRequest && <RequestDrawer id={openRequest} onClose={() => open(null)} onChanged={reload} onOpenDomain={(id) => open("domain", id)} />}
      {openDomain && <DomainDrawer id={openDomain} onClose={() => open(null)} onChanged={reload} />}
    </>
  );
}

/* =========================================================================
   Panou lateral comun
========================================================================= */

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

function useAction(onDone) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const run = useCallback(
    async (fn, ok) => {
      if (busy) return null;
      setBusy(true);
      setMessage(null);
      try {
        const result = await fn();
        if (ok) setMessage({ tone: "ok", text: typeof ok === "function" ? ok(result) : ok });
        await onDone?.(result);
        return result;
      } catch (e) {
        setMessage({ tone: "error", text: errorText(e), data: e?.data });
        return null;
      } finally {
        setBusy(false);
      }
    },
    [busy, onDone]
  );
  return { busy, message, setMessage, run };
}

const Message = ({ message }) =>
  message ? (
    <p className={message.tone === "ok" ? styles.ok : styles.error} role={message.tone === "ok" ? "status" : "alert"}>
      {message.text}
    </p>
  ) : null;

/* =========================================================================
   „Adaugă domeniu”: solicitare inițiată manual (același flux ca cea automată după plată)
========================================================================= */

function AddDomainDrawer({ onClose, onCreated }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState(null);
  const [searchError, setSearchError] = useState("");
  const [vendor, setVendor] = useState(null);
  const [form, setForm] = useState({ serviceId: "", preferredDomain: "", notes: "" });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setResults(null);
      return undefined;
    }
    let alive = true;
    const t = setTimeout(() => {
      api(`${BASE}/vendors${buildQuery({ q: term })}`)
        .then((r) => alive && (setResults(r.items), setSearchError("")))
        .catch((e) => alive && setSearchError(errorText(e, "Căutarea nu a reușit.")));
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q]);

  const choose = (v) => {
    setVendor(v);
    setErrors({});
    setMessage(null);
    const free = v.stores.filter((st) => st.free);
    setForm((f) => ({ ...f, serviceId: free.length === 1 ? free[0].id : "" }));
  };

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const { errors: errs, body } = newRequestPayload(form, vendor);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    setMessage(null);
    try {
      const r = await api(`${BASE}/requests`, { method: "POST", body });
      onCreated(r.request.id);
    } catch (err) {
      setMessage({ tone: "error", text: errorText(err) });
      setBusy(false);
    }
  };

  return (
    <Drawer title="Adaugă domeniu" subtitle={<span className={styles.sub}>Solicitare inițiată de Admin, în același flux ca solicitările de după plată</span>} onClose={onClose}>
      <section className={styles.card} aria-labelledby="add-vendor">
        <h3 id="add-vendor" className={styles.h3}>1. Furnizorul</h3>
        {!vendor ? (
          <>
            <Field label="Caută furnizorul" error={errors.vendor}>
              <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="nume magazin sau email" autoComplete="off" />
            </Field>
            {searchError && <p className={styles.error}>{searchError}</p>}
            {results && results.length === 0 && <p className={styles.muted}>Niciun furnizor găsit.</p>}
            {results && results.length > 0 && (
              <ul className={styles.list} aria-label="Rezultate">
                {results.map((v) => (
                  <li key={v.id}>
                    <button type="button" className={styles.vendorOption} onClick={() => choose(v)}>
                      <strong>{v.name}</strong>
                      <span className={styles.sub}>
                        {v.email || "fără email"} · {v.plan.isPaid ? v.plan.name : "Basic / fără abonament plătit"}
                        {v.plan.inGrace ? " (în grație)" : ""}
                      </span>
                      <Pill tone={v.available > 0 ? "ok" : v.eligible ? "warn" : ""}>
                        {v.eligible ? `${v.available} din ${v.max} disponibile` : "neeligibil"}
                      </Pill>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <>
            <dl className={styles.facts}>
              <dt>Furnizor</dt>
              <dd>
                {vendor.name}
                {vendor.email ? <span className={styles.sub}>{vendor.email}</span> : null}
              </dd>
              <dt>Abonament activ</dt>
              <dd>
                {vendor.plan.isPaid ? vendor.plan.name : "fără abonament Pro / Business"}
                {vendor.plan.inGrace ? " · în perioada de grație" : ""}
              </dd>
              <dt>Domenii</dt>
              <dd>
                <Pill tone={vendor.available > 0 ? "ok" : "bad"}>
                  {vendor.eligible ? `${vendor.available} disponibile din ${vendor.max} (folosite: ${vendor.used})` : "neeligibil"}
                </Pill>
              </dd>
              {vendor.requests.length > 0 && (
                <>
                  <dt>Solicitări existente</dt>
                  <dd>{vendor.requests.map((r) => `#${r.slot}${r.domain ? ` ${r.domain}` : ""}`).join(", ")}</dd>
                </>
              )}
            </dl>
            {errors.vendor && <p className={styles.fieldError}>{errors.vendor}</p>}
            <div className={styles.actions}>
              <button type="button" className={styles.btn} onClick={() => setVendor(null)} disabled={busy}>
                Alt furnizor
              </button>
              <Link className={styles.btn} to={`/admin/vendor-subscriptions?vendor=${encodeURIComponent(vendor.id)}`}>
                Fișa abonamentului
              </Link>
            </div>
          </>
        )}
      </section>

      {vendor && (
        <form className={styles.card} onSubmit={submit} noValidate aria-labelledby="add-details">
          <h3 id="add-details" className={styles.h3}>2. Magazinul și domeniul</h3>
          <Message message={message} />
          <Field label="Magazinul" error={errors.serviceId}>
            <select value={form.serviceId} onChange={(e) => setForm((f) => ({ ...f, serviceId: e.target.value }))}>
              <option value="">Alege magazinul</option>
              {vendor.stores.map((st) => (
                <option key={st.id} value={st.id} disabled={!st.free}>
                  {st.name}
                  {st.free ? "" : ` – are deja ${st.takenBy}`}
                </option>
              ))}
            </select>
          </Field>
          {vendor.stores.length === 0 && <p className={styles.muted}>Furnizorul nu are încă un magazin de produse.</p>}
          <Field label="Domeniul dorit (opțional, se poate confirma după discuție)" error={errors.preferredDomain}>
            <input value={form.preferredDomain} onChange={(e) => setForm((f) => ({ ...f, preferredDomain: e.target.value }))} placeholder="atelierulmeu.ro" autoComplete="off" />
          </Field>
          <Field label="Notițe interne (în notițele furnizorului)">
            <textarea value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} />
          </Field>
          <p className={styles.muted}>Solicitarea nu cumpără și nu rezervă domeniul. Urmează discuția cu furnizorul, confirmarea denumirii și achiziția manuală la RoTLD.</p>
          <div className={styles.actions}>
            <button type="submit" className={styles.primary} disabled={busy || !vendor.eligible || vendor.available <= 0}>
              {busy ? "Se salvează…" : "Inițiază solicitarea"}
            </button>
            <button type="button" className={styles.btn} onClick={onClose} disabled={busy}>
              Renunță
            </button>
          </div>
        </form>
      )}
    </Drawer>
  );
}

/* =========================================================================
   Solicitarea (înainte de achiziție)
========================================================================= */

function RequestDrawer({ id, onClose, onChanged, onOpenDomain }) {
  const [detail, setDetail] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [confirmed, setConfirmed] = useState("");
  const [showPurchase, setShowPurchase] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api(`${BASE}/requests/${encodeURIComponent(id)}`);
      setDetail(r);
      setConfirmed(r.request.configuredDomain || r.request.preferredDomain || "");
    } catch (e) {
      setLoadError(errorText(e, "Solicitarea nu a putut fi încărcată."));
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);
  const { busy, message, run } = useAction(async () => {
    await load();
    onChanged();
  });

  const r = detail?.request;
  return (
    <Drawer
      title={r ? `Solicitare domeniu ${r.slot} – ${detail.vendor.name}` : "Solicitare de domeniu"}
      subtitle={r ? <Pill tone={STAGE_TONES[r.stage]}>{r.stageLabel}</Pill> : null}
      onClose={onClose}
    >
      {loadError && <p className={styles.error}>{loadError}</p>}
      {!detail ? (
        !loadError && <p className={styles.muted}>Se încarcă…</p>
      ) : (
        <>
          <Message message={message} />
          <section className={styles.card}>
            <h3 className={styles.h3}>Furnizor și abonament</h3>
            <dl className={styles.facts}>
              <dt>Furnizor</dt>
              <dd>
                <Link to={`/admin/vendor-subscriptions?vendor=${encodeURIComponent(detail.vendor.id)}`}>{detail.vendor.name}</Link>
              </dd>
              <dt>Abonament</dt>
              <dd>
                {detail.plan.name} {detail.plan.isPaid ? "" : "(fără abonament plătit activ)"}
              </dd>
              <dt>Solicitare creată</dt>
              <dd>{formatDateTime(r.createdAt)} ({r.source === "admin" ? "adăugată de Admin" : r.source === "vendor_existing" ? "domeniu deținut deja de furnizor" : "după prima plată confirmată"})</dd>
              <dt>Domeniu propus</dt>
              <dd>{r.preferredDomain || "—"}</dd>
            </dl>
          </section>

          <section className={styles.card}>
            <div className={styles.cardHead}>
              <h3 className={styles.h3}>Discuții telefonice</h3>
              <Link className={styles.btn} to={`/admin/meetings?vendorId=${encodeURIComponent(detail.vendor.id)}`}>
                Programări
              </Link>
            </div>
            {detail.meetings.length === 0 ? (
              <p className={styles.muted}>Nicio discuție programată. Furnizorul trebuie contactat.</p>
            ) : (
              <ul className={styles.list}>
                {detail.meetings.map((m) => (
                  <li key={m.id}>
                    {formatDateTime(m.startsAt)} · {m.status}
                    {m.preferredDomain ? ` · propus: ${m.preferredDomain}` : ""}
                  </li>
                ))}
              </ul>
            )}
            {r.status === "OPEN" && (
              <div className={styles.actions}>
                <button type="button" className={styles.btn} disabled={busy} onClick={() => run(() => api(`${BASE}/requests/${encodeURIComponent(id)}`, { method: "PATCH", body: { inDiscussion: true } }), "Solicitarea este în discuție.")}>
                  Marchează „În discuție”
                </button>
              </div>
            )}
          </section>

          <section className={styles.card}>
            <h3 className={styles.h3}>Domeniul stabilit cu furnizorul</h3>
            <p className={styles.muted}>Confirmarea denumirii nu rezervă și nu cumpără domeniul. Verifică disponibilitatea manual, la RoTLD.</p>
            <div className={styles.row}>
              <Field label="Domeniu confirmat">
                <input value={confirmed} onChange={(e) => setConfirmed(e.target.value)} placeholder="atelierulmeu.ro" />
              </Field>
              <button
                type="button"
                className={styles.btn}
                disabled={busy || !confirmed.trim()}
                onClick={() => run(() => api(`${BASE}/requests/${encodeURIComponent(id)}`, { method: "PATCH", body: { confirmedDomain: confirmed } }), "Domeniul a fost confirmat.")}
              >
                Confirmă domeniul
              </button>
            </div>
          </section>

          {r.domain ? (
            <p className={styles.notice}>
              Domeniul {r.domain.hostname} a fost deja achiziționat.{" "}
              <button type="button" className={styles.link} onClick={() => onOpenDomain(r.domain.id)}>
                Deschide fișa domeniului
              </button>
            </p>
          ) : showPurchase ? (
            <PurchaseForm
              request={r}
              vendorId={detail.vendor.id}
              stores={detail.stores}
              onCancel={() => setShowPurchase(false)}
              onDone={(domainId) => {
                onChanged();
                onOpenDomain(domainId);
              }}
            />
          ) : (
            <div className={styles.actions}>
              <button type="button" className={styles.primary} onClick={() => setShowPurchase(true)}>
                Confirmă achiziționarea
              </button>
              <span className={styles.muted}>după ce ai cumpărat domeniul de la RoTLD</span>
            </div>
          )}
        </>
      )}
    </Drawer>
  );
}

function PurchaseForm({ request, vendorId, stores, onCancel, onDone }) {
  const [form, setForm] = useState(() => emptyPurchaseForm(request));
  const [errors, setErrors] = useState({});
  const [files, setFiles] = useState({ invoice: null, proof: null });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.type === "checkbox" ? e.target.checked : e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const { errors: errs, body } = purchasePayload(form, { requestId: request?.id, vendorId });
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    setMessage(null);
    try {
      const created = await api(BASE, { method: "POST", body });
      const domainId = created.domain.id;
      // documentele justificative, pe costul achiziției (private, doar Admin)
      if (files.invoice || files.proof) {
        const detail = await api(`${BASE}/${encodeURIComponent(domainId)}`);
        const costId = detail.costs.find((c) => c.kind === "PURCHASE")?.id;
        for (const [kind, file] of [
          ["INVOICE", files.invoice],
          ["PAYMENT_PROOF", files.proof],
        ]) {
          if (!file || !costId) continue;
          const fd = new FormData();
          fd.set("kind", kind);
          fd.set("file", file);
          await api(`${BASE}/costs/${encodeURIComponent(costId)}/documents`, { method: "POST", body: fd });
        }
      }
      onDone(domainId);
    } catch (err) {
      setMessage({ tone: "error", text: errorText(err) });
      setBusy(false);
    }
  };

  return (
    <form className={styles.card} onSubmit={submit} noValidate aria-labelledby="purchase-title">
      <h3 id="purchase-title" className={styles.h3}>{form.ownedByVendor ? "Confirmă domeniul deținut de furnizor" : "Confirmă achiziționarea domeniului"}</h3>
      <p className={styles.muted}>
        {form.ownedByVendor
          ? "Domeniul este deja al furnizorului: Artfest nu îl cumpără și nu îi plătește reînnoirea. Verifică titularul și data expirării (registrul domeniului), apoi conectează-l. Înregistrările DNS existente (email etc.) se păstrează."
          : "Completează datele de pe factura RoTLD. Nu introduce date de card. După salvare domeniul trece în „Achiziționat – pregătit pentru conectare”."}
      </p>
      <Message message={message} />
      <div className={styles.formGrid}>
        <Field label={form.ownedByVendor ? "Domeniul furnizorului" : "Domeniu achiziționat"} error={errors.hostname}>
          <input value={form.hostname} onChange={set("hostname")} placeholder="atelierulmeu.ro" autoComplete="off" />
        </Field>
        <Field label="Magazinul asociat" error={errors.serviceId}>
          <select value={form.serviceId} onChange={set("serviceId")}>
            <option value="">Alege magazinul</option>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Tip titular">
          <select value={form.registrantType} onChange={set("registrantType")}>
            <option value="COMPANY">Firmă</option>
            <option value="PERSON">Persoană fizică</option>
          </select>
        </Field>
        <Field label="Titularul dreptului de folosință" error={errors.registrantName}>
          <input value={form.registrantName} onChange={set("registrantName")} autoComplete="off" />
        </Field>
        {form.registrantType === "COMPANY" && (
          <Field label="CUI titular (opțional)">
            <input value={form.registrantTaxId} onChange={set("registrantTaxId")} autoComplete="off" />
          </Field>
        )}
        <Field label="Data achiziționării" error={errors.purchasedAt}>
          <input type="date" value={form.purchasedAt} onChange={set("purchasedAt")} />
        </Field>
        <Field label="Data expirării" error={errors.expiresAt}>
          <input type="date" value={form.expiresAt} onChange={set("expiresAt")} />
        </Field>
        {!form.ownedByVendor && (<>
        <Field label="Cost total" error={errors.amount}>
          <input inputMode="decimal" value={form.amount} onChange={set("amount")} placeholder="72,50" />
        </Field>
        <Field label="Moneda">
          <select value={form.currency} onChange={set("currency")}>
            <option value="RON">RON</option>
            <option value="EUR">EUR</option>
          </select>
        </Field>
        <Field label="Cost suportat de Artfest (gol = tot)" error={errors.artfestCost}>
          <input inputMode="decimal" value={form.artfestCost} onChange={set("artfestCost")} />
        </Field>
        <Field label="Data plății">
          <input type="date" value={form.paidAt} onChange={set("paidAt")} />
        </Field>
        <Field label="Număr factură">
          <input value={form.invoiceNumber} onChange={set("invoiceNumber")} />
        </Field>
        <Field label="Data facturii">
          <input type="date" value={form.invoiceDate} onChange={set("invoiceDate")} />
        </Field>
        <Field label="Beneficiarul facturii">
          <input value={form.invoiceBeneficiary} onChange={set("invoiceBeneficiary")} placeholder="Artfest" />
        </Field>
        <Field label="Modalitatea de plată">
          <select value={form.paymentMethod} onChange={set("paymentMethod")}>
            {PAYMENT_OPTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Factura RoTLD (PDF/JPG/PNG, opțional)">
          <input type="file" accept="application/pdf,image/jpeg,image/png" onChange={(e) => setFiles((f) => ({ ...f, invoice: e.target.files?.[0] || null }))} />
        </Field>
        <Field label="Dovada plății (opțional)">
          <input type="file" accept="application/pdf,image/jpeg,image/png" onChange={(e) => setFiles((f) => ({ ...f, proof: e.target.files?.[0] || null }))} />
        </Field>
        </>)}
        <Field label="Mod DNS">
          <select value={form.dnsMode} onChange={set("dnsMode")}>
            <option value="vercel_nameservers">{DNS_MODE_LABELS.vercel_nameservers} – implicit</option>
            <option value="external_records">{DNS_MODE_LABELS.external_records}</option>
          </select>
        </Field>
      </div>
      <label className={styles.check}>
        <input type="checkbox" checked={form.wwwEnabled} onChange={set("wwwEnabled")} /> Alias www (redirecționează spre domeniul principal)
      </label>
      <label className={styles.check}>
        <input type="checkbox" checked={form.registrantVerified} onChange={set("registrantVerified")} />{" "}
        {form.ownedByVendor ? "Am verificat că titularul domeniului este furnizorul" : "Am verificat la RoTLD că titularul este furnizorul"}
      </label>
      {errors.registrantVerified && <span className={styles.fieldError}>{errors.registrantVerified}</span>}
      <Field label="Notițe interne">
        <textarea value={form.notes} onChange={set("notes")} />
      </Field>
      <div className={styles.actions}>
        <button type="submit" className={styles.primary} disabled={busy}>
          {busy ? "Se salvează…" : form.ownedByVendor ? "Salvează domeniul" : "Salvează achiziția"}
        </button>
        <button type="button" className={styles.btn} onClick={onCancel} disabled={busy}>
          Renunță
        </button>
      </div>
    </form>
  );
}

/* =========================================================================
   Fișa domeniului
========================================================================= */

function DomainDrawer({ id, onClose, onChanged }) {
  const [detail, setDetail] = useState(null);
  const [loadError, setLoadError] = useState("");

  const load = useCallback(async () => {
    try {
      setDetail(await api(`${BASE}/${encodeURIComponent(id)}`));
    } catch (e) {
      setLoadError(errorText(e, "Domeniul nu a putut fi încărcat."));
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);
  const { busy, message, setMessage, run } = useAction(async () => {
    await load();
    onChanged();
  });

  const post = (path, body) => api(`${BASE}/${encodeURIComponent(id)}${path}`, { method: "POST", body: body || {} });
  const techResult = (r) => {
    if (r?.status === "ERROR") return r.message;
    const base = `Rezultatul verificării: ${r?.status ? statusText(r.status) : "actualizat"}.`;
    return r?.dnsModeSwitched ? `Domeniul are servicii DNS existente sau situația DNS este neclară: se păstrează furnizorul DNS actual (fără schimbarea nameserverelor). ${base}` : base;
  };
  const connect = () => run(() => post("/connect"), techResult);

  if (!detail) {
    return (
      <Drawer title="Domeniu" onClose={onClose}>
        {loadError ? <p className={styles.error}>{loadError}</p> : <p className={styles.muted}>Se încarcă…</p>}
      </Drawer>
    );
  }

  const d = detail.domain;
  const ins = detail.instructions;
  const connectedOnce = Boolean(d.connectedAt);
  const canConnect = ["PURCHASED", "ERROR", "DISCONNECTED", "NEEDS_VERIFICATION"].includes(d.techStatus) || !detail.domain.providerProjectRef;
  const canCheck = !["PURCHASED", "DISCONNECTED"].includes(d.techStatus) || (d.techStatus === "PURCHASED" && d.providerProjectRef);

  return (
    <Drawer
      title={d.hostname}
      subtitle={
        <span className={styles.actions}>
          <Pill tone={STAGE_TONES[d.stage]}>{d.stageLabel}</Pill>
          <span className={styles.sub}>tehnic: {d.techStatusLabel}</span>
        </span>
      }
      onClose={onClose}
    >
      <InfraBanner infra={detail.infra} />
      <Message message={message} />

      <section className={styles.card}>
        <div className={styles.cardHead}>
          <h3 className={styles.h3}>Legături</h3>
        </div>
        <div className={styles.actions}>
          <Link className={styles.btn} to={`/admin/vendor-subscriptions?vendor=${encodeURIComponent(detail.vendor.id)}`}>
            Furnizor și abonament
          </Link>
          <Link className={styles.btn} to={`/admin/meetings?vendorId=${encodeURIComponent(detail.vendor.id)}`}>
            Programări
          </Link>
          {detail.store?.slug && (
            <a className={styles.btn} href={`/magazin/${encodeURIComponent(detail.store.slug)}`} target="_blank" rel="noreferrer">
              Magazinul în Artfest
            </a>
          )}
        </div>
      </section>

      <GeneralSection detail={detail} busy={busy} run={run} />

      <section className={styles.card} aria-labelledby="tech-title">
        <h3 id="tech-title" className={styles.h3}>Conectare tehnică</h3>
        <dl className={styles.facts}>
          <dt>Proiect găzduire</dt>
          <dd>{d.providerProjectRef ? `${d.providerProjectRef} (${d.provider === "vercel" ? "Vercel" : "simulat"})` : "neconectat încă"}</dd>
          <dt>DNS</dt>
          <dd>{DNS_MODE_LABELS[d.dnsMode] || d.dnsMode}</dd>
          <dt>Nameservere observate</dt>
          <dd>{ins.observedNameservers.length ? ins.observedNameservers.join(", ") : "—"}</dd>
          <dt>Proprietate</dt>
          <dd>{d.verified === true ? "Verificată" : d.verified === false ? "Neverificată" : "—"}</dd>
          <dt>Certificat SSL</dt>
          <dd>{TECH_FIELD_LABELS[d.sslStatus] || "—"}</dd>
          <dt>HTTPS</dt>
          <dd>{TECH_FIELD_LABELS[d.httpsStatus] || "—"}</dd>
          <dt>www</dt>
          <dd>{d.wwwEnabled ? TECH_FIELD_LABELS[d.wwwStatus] || "—" : "dezactivat"}</dd>
          <dt>Magazinul răspunde</dt>
          <dd>{TECH_FIELD_LABELS[d.siteStatus] || "—"}</dd>
          <dt>Ultima verificare</dt>
          <dd>{formatDateTime(d.lastCheckedAt)}</dd>
        </dl>
        {d.lastError && (
          <p className={styles.error} role="alert">
            {d.lastError}
          </p>
        )}

        <DnsCheck ins={ins} />

        {ins.verification.length > 0 && (d.techStatus === "NEEDS_VERIFICATION" || (d.dnsMode === "external_records" && d.techStatus !== "CONNECTED")) && (
          <div className={styles.rows}>
            <p className={styles.muted}>Adaugă această înregistrare TXT de verificare în DNS-ul domeniului (pe lângă cele existente), apoi „Verifică din nou”:</p>
            {ins.verification.map((v) => (
              <div key={v.domain + v.value} className={styles.rows}>
                <CopyRow label="Nume" value={v.domain} />
                <CopyRow label={v.type} value={v.value} />
              </div>
            ))}
          </div>
        )}

        {d.dnsMode === "vercel_nameservers" && d.techStatus !== "DISCONNECTED" && !["CONNECTED"].includes(d.techStatus) && (
          <div className={styles.rows}>
            <h4 className={styles.h3}>Nameserverele de configurat la RoTLD</h4>
            {ins.nameservers.map((ns, i) => (
              <CopyRow key={ns} label={`NS ${i + 1}`} value={ns} />
            ))}
            <ol className={styles.steps}>
              {ins.steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
            {d.nameserversConfirmedAt && <p className={styles.muted}>Confirmat de Admin: {formatDateTime(d.nameserversConfirmedAt)}. Domeniul se consideră conectat doar după verificarea tehnică.</p>}
          </div>
        )}
        {d.dnsMode === "external_records" && d.techStatus !== "CONNECTED" && d.techStatus !== "DISCONNECTED" && (
          <div className={styles.rows}>
            <h4 className={styles.h3}>Înregistrări de adăugat la furnizorul DNS actual</h4>
            {ins.records.length === 0 ? (
              <p className={styles.muted}>Valorile vin din integrarea Vercel după „Conectează domeniul”.</p>
            ) : (
              ins.records.map((rec) => <CopyRow key={rec.type + rec.name} label={`${rec.type} ${rec.name}`} value={rec.value} />)
            )}
            {ins.conflicts.length > 0 && (
              <div className={styles.notice} role="note">
                <strong>Înregistrări de site existente</strong> (se înlocuiesc doar cu acordul furnizorului; site-ul vechi se oprește):
                <ul>
                  {ins.conflicts.map((c) => (
                    <li key={c.type + c.name + c.current}>
                      {c.type} {c.name}: {c.current}
                      {c.replaceWith ? ` → ${c.replaceWith}` : " (se elimină doar dacă împiedică verificarea)"}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <ol className={styles.steps}>
              {ins.steps.map((st) => (
                <li key={st}>{st}</li>
              ))}
            </ol>
          </div>
        )}

        {d.simulation && (
          <Field label="Scenariu simulare (doar test)">
            <select
              value={d.simulation.scenario}
              disabled={busy}
              onChange={(e) => run(() => api(`${BASE}/${encodeURIComponent(id)}`, { method: "PATCH", body: { simulationScenario: e.target.value } }), "Scenariul simulării a fost schimbat.")}
            >
              {SIM_SCENARIOS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
        )}

        <div className={styles.actions}>
          {canConnect && (
            <button type="button" className={styles.primary} disabled={busy} onClick={connect}>
              {busy ? "Se lucrează…" : d.techStatus === "DISCONNECTED" ? "Reconectează domeniul" : "Conectează domeniul"}
            </button>
          )}
          {d.dnsMode === "vercel_nameservers" && ins.dnsCheck?.nameserversAllowed !== false && d.providerProjectRef && ["AWAITING_NAMESERVERS", "AWAITING_DNS"].includes(d.techStatus) && (
            <button type="button" className={styles.btn} disabled={busy} onClick={() => run(() => post("/nameservers-confirmed"), techResult)}>
              Am configurat nameserverele
            </button>
          )}
          {canCheck && d.techStatus !== "DISCONNECTED" && (
            <button type="button" className={styles.btn} disabled={busy} onClick={() => run(() => post("/check"), techResult)}>
              Verifică din nou
            </button>
          )}
        </div>
        {!connectedOnce && <p className={styles.muted}>Operațiunile sunt idempotente: reapăsarea nu creează domenii sau înregistrări duplicate.</p>}
      </section>

      <PublicationSection detail={detail} busy={busy} run={run} post={post} />
      <RenewalSection detail={detail} busy={busy} run={run} />
      <CostsSection detail={detail} busy={busy} run={run} setMessage={setMessage} />

      <section className={styles.card} aria-labelledby="hist-title">
        <h3 id="hist-title" className={styles.h3}>Istoricul operațiunilor</h3>
        {detail.events.length === 0 ? (
          <p className={styles.muted}>Nicio operațiune.</p>
        ) : (
          <ul className={styles.timeline}>
            {detail.events.map((e) => (
              <li key={e.id} data-tone={e.toStatus === "ERROR" || /failed/.test(e.action) ? "bad" : e.toStatus === "CONNECTED" ? "ok" : ""}>
                <strong>{e.message || e.action}</strong>
                <span className={styles.sub}>
                  {formatDateTime(e.createdAt)} · {e.action}
                  {e.fromStatus || e.toStatus ? ` · ${e.fromStatus || "—"} → ${e.toStatus || "—"}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <DisconnectSection detail={detail} busy={busy} run={run} post={post} />
    </Drawer>
  );
}

const STATUS_TEXT = {
  PURCHASED: "achiziționat, neconectat",
  NEEDS_VERIFICATION: "necesită verificarea proprietății",
  AWAITING_NAMESERVERS: "așteaptă configurarea nameserverelor la RoTLD",
  AWAITING_DNS: "așteaptă propagarea DNS",
  AWAITING_SSL: "așteaptă certificatul SSL",
  CONNECTED: "conectat tehnic",
  DISCONNECTED: "deconectat",
};
const statusText = (s) => STATUS_TEXT[s] || s;

/** Serviciile DNS existente: ce s-a găsit, metoda aleasă, ce rămâne neatins. */
function DnsCheck({ ins }) {
  const c = ins.dnsCheck;
  if (!c) {
    return <p className={styles.muted}>Serviciile DNS existente se verifică la „Conectează domeniul”: domeniu nou → nameservere Vercel; email, site sau situație neclară → se păstrează furnizorul DNS actual.</p>;
  }
  return (
    <div className={styles.notice} role="note" aria-label="Verificarea DNS">
      <p className={styles.sectionTitle}>
        <Pill tone={DNS_CHECK_TONES[c.status]}>{c.label}</Pill>
        <span className={styles.sub}>verificat {formatDateTime(c.checkedAt)}</span>
      </p>
      {c.reasons.length > 0 && (
        <ul>
          {c.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      {!c.nameserversAllowed && (
        <p>
          <strong>Nameserverele nu se schimbă.</strong> Se păstrează furnizorul DNS actual
          {c.currentNameservers?.length ? ` (${c.currentNameservers.join(", ")})` : ""}; se adaugă doar înregistrările de mai jos.
        </p>
      )}
      {ins.preserve.length > 0 && (
        <>
          <p>Rămân neatinse (aparțin altor servicii):</p>
          <ul>
            {ins.preserve.map((r) => (
              <li key={r.type + r.value}>
                {r.type} {r.name} {r.value}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function GeneralSection({ detail, busy, run }) {
  const d = detail.domain;
  const [notes, setNotes] = useState(d.notes || "");
  const patch = (body, ok) => run(() => api(`${BASE}/${encodeURIComponent(d.id)}`, { method: "PATCH", body }), ok);
  const preConnect = !d.connectedAt && ["PURCHASED", "ERROR", "DISCONNECTED"].includes(d.techStatus);
  return (
    <section className={styles.card} aria-labelledby="gen-title">
      <h3 id="gen-title" className={styles.h3}>Date generale</h3>
      <dl className={styles.facts}>
        <dt>Furnizor</dt>
        <dd>{detail.vendor.name}</dd>
        <dt>Abonament</dt>
        <dd>
          {detail.plan.name}
          {detail.plan.isPaid ? ` · ${detail.plan.period === "year" ? "anual" : "lunar"} · până la ${formatDate(detail.plan.endAt)}` : " (fără abonament plătit activ)"}
          {detail.plan.inGrace ? " · în perioada de grație" : ""}
        </dd>
        <dt>Domeniu solicitat inițial</dt>
        <dd>{detail.request?.preferredDomain || "—"}</dd>
        <dt>Domeniu confirmat</dt>
        <dd>{detail.request?.configuredDomain || "—"}</dd>
        <dt>Domeniu achiziționat</dt>
        <dd>{d.hostname}</dd>
        <dt>Alias www</dt>
        <dd>{d.wwwHostname || "dezactivat"}</dd>
        <dt>Registrar</dt>
        <dd>{d.registrar}</dd>
        <dt>Titular</dt>
        <dd>
          {d.registrant.name} ({d.registrant.type === "COMPANY" ? "firmă" : "persoană fizică"}
          {d.registrant.taxId ? `, ${d.registrant.taxId}` : ""}) · {d.registrant.verified ? "verificat" : "neverificat"}
        </dd>
        <dt>Achiziționat</dt>
        <dd>{formatDate(d.purchasedAt)}</dd>
        <dt>Expiră</dt>
        <dd>{formatDate(d.expiresAt)}</dd>
      </dl>
      <div className={styles.row}>
        <Field label="Magazinul asociat">
          <select value={detail.store?.serviceId || ""} disabled={busy || Boolean(d.publicationApprovedAt)} onChange={(e) => patch({ serviceId: e.target.value || null }, "Magazinul asociat a fost schimbat.")}>
            <option value="">Fără magazin</option>
            {detail.stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        {preConnect && (
          <Field label="Mod DNS">
            <select value={d.dnsMode} disabled={busy} onChange={(e) => patch({ dnsMode: e.target.value }, "Modul DNS a fost schimbat.")}>
              <option value="vercel_nameservers" disabled={detail.instructions.dnsCheck?.nameserversAllowed === false}>
                {DNS_MODE_LABELS.vercel_nameservers}
                {detail.instructions.dnsCheck?.nameserversAllowed === false ? " – indisponibil (servicii existente)" : ""}
              </option>
              <option value="external_records">{DNS_MODE_LABELS.external_records}</option>
            </select>
          </Field>
        )}
      </div>
      <div className={styles.actions}>
        {!d.registrant.verified && (
          <button type="button" className={styles.btn} disabled={busy} onClick={() => patch({ registrantVerified: true }, "Titularul a fost marcat ca verificat.")}>
            Am verificat titularul
          </button>
        )}
        {preConnect && (
          <button type="button" className={styles.btn} disabled={busy} onClick={() => patch({ wwwEnabled: !d.wwwEnabled }, "Aliasul www a fost actualizat.")}>
            {d.wwwEnabled ? "Dezactivează www" : "Activează www"}
          </button>
        )}
      </div>
      <Field label="Notițe interne">
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <div className={styles.actions}>
        <button type="button" className={styles.btn} disabled={busy || notes === (d.notes || "")} onClick={() => patch({ notes: notes || null }, "Notițele au fost salvate.")}>
          Salvează notițele
        </button>
      </div>
    </section>
  );
}

function PublicationSection({ detail, busy, run, post }) {
  const p = detail.publication;
  const d = detail.domain;
  return (
    <section className={styles.card} aria-labelledby="pub-title">
      <h3 id="pub-title" className={styles.h3}>Publicarea magazinului pe domeniu</h3>
      <p className={styles.muted}>Un domeniu conectat tehnic nu înseamnă magazin publicat. Publicul vede doar versiunea publicată, numai când toate condițiile sunt îndeplinite.</p>
      {p.testMode && (
        <p className={styles.infra} role="note">
          <strong>Mod test local.</strong> Dreptul de publicare vine din mediul de dezvoltare (bază DEV), nu din plan. În producție se aplică regulile abonamentului.
        </p>
      )}
      <ul className={styles.checks}>
        {p.checks.map((c) => (
          <li key={c.key} data-ok={String(c.ok)}>
            <span className={styles.mark} aria-hidden="true">
              {c.ok ? "✓" : "✗"}
            </span>
            <span>
              {c.label}
              <span className={styles.srOnly}>{c.ok ? " – îndeplinit" : " – neîndeplinit"}</span>
              {!c.ok && <span className={styles.hint}>{c.hint}</span>}
            </span>
          </li>
        ))}
      </ul>
      {p.suspended && <p className={styles.error}>Magazinul este suspendat: abonamentul nu mai include magazinul independent. Configurația, produsele și domeniul se păstrează.</p>}
      <div className={styles.actions}>
        {!d.publicationApprovedAt ? (
          <button type="button" className={styles.primary} disabled={busy || !p.ready} onClick={() => run(() => post("/publication/approve"), "Publicarea pe domeniu a fost aprobată.")}>
            Aprobă publicarea
          </button>
        ) : (
          <button type="button" className={styles.btn} disabled={busy} onClick={() => run(() => post("/publication/revoke", { reason: "retras din Admin" }), "Publicarea a fost retrasă. Domeniul rămâne conectat.")}>
            Retrage publicarea (suspendare manuală)
          </button>
        )}
        {d.publicationApprovedAt && <span className={styles.muted}>aprobat {formatDateTime(d.publicationApprovedAt)}</span>}
      </div>
    </section>
  );
}

function RenewalSection({ detail, busy, run }) {
  const r = detail.renewal;
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(() => ({ amount: "", artfestCost: "", currency: r.currency || "RON", paidAt: "", invoiceNumber: "", invoiceDate: "", invoiceBeneficiary: "", paymentMethod: "company_card", newExpiresAt: "", notes: "", idempotencyKey: newIdempotencyKey() }));
  const [errors, setErrors] = useState({});
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    const { errors: errs, body } = renewalPayload(form);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const ok = await run(() => api(`${BASE}/${encodeURIComponent(detail.domain.id)}/renewals`, { method: "POST", body }), "Reînnoirea a fost înregistrată. Istoricul anterior se păstrează.");
    if (ok) {
      setOpen(false);
      setForm((f) => ({ ...f, idempotencyKey: newIdempotencyKey() }));
    }
  };
  return (
    <section className={styles.card} aria-labelledby="ren-title">
      <h3 id="ren-title" className={styles.h3}>Reînnoire</h3>
      <dl className={styles.facts}>
        <dt>Expiră</dt>
        <dd>{formatDate(r.dueAt)}</dd>
        <dt>Eligibilitate</dt>
        <dd>
          <Pill tone={RENEWAL_TONES[r.status]}>{RENEWAL_LABELS[r.status]}</Pill>
          <span className={styles.sub}>{r.reason}</span>
        </dd>
        <dt>Cost estimat</dt>
        <dd>{r.estimatedCostCents !== null ? formatAmount(r.estimatedCostCents, r.currency) : "—"}</dd>
        <dt>Reînnoiri înregistrate</dt>
        <dd>{r.renewals}</dd>
      </dl>
      <p className={styles.muted}>Plata se face manual la RoTLD. Artfest nu reînnoiește și nu plătește nimic automat. Notificările de expirare apar la 30, 15 și 7 zile și la expirare.</p>
      {!open ? (
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={() => setOpen(true)}>
            Înregistrează o reînnoire plătită
          </button>
        </div>
      ) : (
        <form onSubmit={submit} noValidate className={styles.rows}>
          <div className={styles.formGrid}>
            <Field label="Noua dată de expirare" error={errors.newExpiresAt}>
              <input type="date" value={form.newExpiresAt} onChange={set("newExpiresAt")} />
            </Field>
            <Field label="Cost" error={errors.amount}>
              <input inputMode="decimal" value={form.amount} onChange={set("amount")} />
            </Field>
            <Field label="Moneda">
              <select value={form.currency} onChange={set("currency")}>
                <option value="RON">RON</option>
                <option value="EUR">EUR</option>
              </select>
            </Field>
            <Field label="Cost suportat de Artfest (gol = tot)">
              <input inputMode="decimal" value={form.artfestCost} onChange={set("artfestCost")} />
            </Field>
            <Field label="Data plății">
              <input type="date" value={form.paidAt} onChange={set("paidAt")} />
            </Field>
            <Field label="Număr factură">
              <input value={form.invoiceNumber} onChange={set("invoiceNumber")} />
            </Field>
            <Field label="Data facturii">
              <input type="date" value={form.invoiceDate} onChange={set("invoiceDate")} />
            </Field>
            <Field label="Beneficiar factură">
              <input value={form.invoiceBeneficiary} onChange={set("invoiceBeneficiary")} />
            </Field>
          </div>
          <div className={styles.actions}>
            <button type="submit" className={styles.primary} disabled={busy}>
              Salvează reînnoirea
            </button>
            <button type="button" className={styles.btn} onClick={() => setOpen(false)}>
              Renunță
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function CostsSection({ detail, busy, run, setMessage }) {
  const upload = (costId, kind, file) => {
    if (!file) return;
    const fd = new FormData();
    fd.set("kind", kind);
    fd.set("file", file);
    run(() => api(`${BASE}/costs/${encodeURIComponent(costId)}/documents`, { method: "POST", body: fd }), "Documentul a fost încărcat (privat).");
  };
  const download = async (doc) => {
    try {
      await downloadPrivate(`${BASE}/documents/${encodeURIComponent(doc.id)}`, doc.fileName);
    } catch (e) {
      setMessage({ tone: "error", text: errorText(e) });
    }
  };
  return (
    <section className={styles.card} aria-labelledby="cost-title">
      <h3 id="cost-title" className={styles.h3}>Costuri și documente</h3>
      <p className={styles.muted}>Costurile doar se adaugă; corecțiile apar ca rânduri noi. Documentele sunt private și se descarcă doar din Admin.</p>
      <ul className={styles.list}>
        {detail.costs.map((c) => (
          <li key={c.id} style={c.superseded ? { opacity: 0.6 } : undefined}>
            <span>
              <strong>{c.kind === "PURCHASE" ? "Achiziție" : "Reînnoire"}</strong> · {formatAmount(c.amountCents, c.currency)}
              {c.artfestCostCents !== c.amountCents ? ` (Artfest: ${formatAmount(c.artfestCostCents, c.currency)})` : ""} · plătit {formatDate(c.paidAt)}
              {c.superseded ? " · înlocuit de o corecție" : ""}
            </span>
            <span className={styles.sub}>
              Factura {c.invoiceNumber || "—"} din {formatDate(c.invoiceDate)} · beneficiar {c.invoiceBeneficiary || "—"} · {c.serviceProvider}
              {c.expiresAtAfter ? ` · valabil până la ${formatDate(c.expiresAtAfter)}` : ""}
            </span>
            {c.notes && <span className={styles.sub}>{c.notes}</span>}
            <span className={styles.actions}>
              <Pill tone={DOCS_TONES[c.docsStatus]}>{DOCS_LABELS[c.docsStatus]}</Pill>
              {c.documents.map((doc) => (
                <button key={doc.id} type="button" className={styles.link} onClick={() => download(doc)}>
                  {doc.kind === "INVOICE" ? "Factură" : doc.kind === "PAYMENT_PROOF" ? "Dovadă plată" : "Document"}: {doc.fileName}
                </button>
              ))}
            </span>
            {!c.superseded && (
              <span className={styles.actions}>
                <label className={styles.btn}>
                  Încarcă factura
                  <input type="file" hidden accept="application/pdf,image/jpeg,image/png" disabled={busy} onChange={(e) => upload(c.id, "INVOICE", e.target.files?.[0])} />
                </label>
                <label className={styles.btn}>
                  Încarcă dovada plății
                  <input type="file" hidden accept="application/pdf,image/jpeg,image/png" disabled={busy} onChange={(e) => upload(c.id, "PAYMENT_PROOF", e.target.files?.[0])} />
                </label>
                {c.documents.length > 0 && c.docsStatus !== "VERIFIED" && (
                  <button type="button" className={styles.btn} disabled={busy} onClick={() => run(() => api(`${BASE}/costs/${encodeURIComponent(c.id)}/docs-status`, { method: "PATCH", body: { status: "VERIFIED" } }), "Documentele au fost marcate ca verificate.")}>
                    Marchează verificate
                  </button>
                )}
                {c.documents.length > 0 && c.docsStatus !== "REJECTED" && (
                  <button type="button" className={styles.btn} disabled={busy} onClick={() => run(() => api(`${BASE}/costs/${encodeURIComponent(c.id)}/docs-status`, { method: "PATCH", body: { status: "REJECTED" } }), "Documentele au fost marcate ca respinse.")}>
                    Respinge
                  </button>
                )}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function DisconnectSection({ detail, busy, run, post }) {
  const d = detail.domain;
  const [open, setOpen] = useState(false);
  const [confirmHostname, setConfirm] = useState("");
  const [reason, setReason] = useState("");
  if (d.techStatus === "DISCONNECTED") {
    return (
      <section className={styles.card}>
        <h3 className={styles.h3}>Deconectat</h3>
        <p className={styles.muted}>
          {formatDateTime(d.disconnectedAt)}: {d.disconnectReason}. Domeniul, titularul și DNS-ul furnizorului nu au fost modificate.
        </p>
      </section>
    );
  }
  return (
    <section className={`${styles.card} ${styles.dangerCard}`} aria-labelledby="disc-title">
      <h3 id="disc-title" className={styles.h3}>Deconectare definitivă</h3>
      <p className={styles.muted}>
        Scoate domeniul din proiectul magazinelor. Este diferită de suspendarea publicării. Nu șterge domeniul, nu schimbă titularul și nu modifică serviciile externe ale furnizorului.
      </p>
      {!open ? (
        <div className={styles.actions}>
          <button type="button" className={styles.danger} onClick={() => setOpen(true)}>
            Deconectează domeniul…
          </button>
        </div>
      ) : (
        <div className={styles.rows}>
          <Field label={`Scrie domeniul pentru confirmare: ${d.hostname}`}>
            <input value={confirmHostname} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Motivul (rămâne în istoric)">
            <input value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.danger}
              disabled={busy || confirmHostname.trim().toLowerCase() !== d.hostname || reason.trim().length < 3}
              onClick={() => run(() => post("/disconnect", { confirmHostname, reason }), "Domeniul a fost deconectat.")}
            >
              Confirm deconectarea
            </button>
            <button type="button" className={styles.btn} onClick={() => setOpen(false)}>
              Renunță
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/* =========================================================================
   Evidența financiară
========================================================================= */

function FinanceTab({ openDomain }) {
  const [period, setPeriod] = useState(() => periodPreset("year"));
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    setError("");
    api(`${BASE}/finance/summary${buildQuery(period)}`)
      .then((r) => alive && setData(r))
      .catch((e) => alive && setError(errorText(e, "Evidența nu a putut fi încărcată.")));
    return () => {
      alive = false;
    };
  }, [period]);

  const exportCsv = async () => {
    try {
      await downloadPrivate(`${BASE}/finance/export.csv${buildQuery(period)}`, "domenii-costuri.csv");
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <section className={styles.card} aria-labelledby="fin-period">
        <h2 id="fin-period" className={styles.h2}>Perioada</h2>
        <div className={styles.filters}>
          <label className={styles.field}>
            De la
            <input type="date" value={period.from} onChange={(e) => setPeriod((p) => ({ ...p, from: e.target.value }))} />
          </label>
          <label className={styles.field}>
            Până la
            <input type="date" value={period.to} onChange={(e) => setPeriod((p) => ({ ...p, to: e.target.value }))} />
          </label>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={() => setPeriod(periodPreset("month"))}>
            Luna curentă
          </button>
          <button type="button" className={styles.btn} onClick={() => setPeriod(periodPreset("year"))}>
            Anul curent
          </button>
          <button type="button" className={styles.btn} onClick={() => setPeriod(periodPreset("lastYear"))}>
            Anul trecut
          </button>
          <button type="button" className={styles.primary} onClick={exportCsv}>
            Export CSV pentru contabilitate
          </button>
        </div>
        {data && <p className={styles.muted}>{data.note}</p>}
      </section>

      {data && (
        <>
          <section className={styles.card} aria-labelledby="fin-totals">
            <h2 id="fin-totals" className={styles.h2}>Cheltuieli suportate de Artfest</h2>
            <div className={styles.stats}>
              <div className={styles.stat}>
                <span className={styles.statLabel}>Luna curentă</span>
                <strong className={styles.statValue}>{formatAmounts(data.totals.month)}</strong>
              </div>
              <div className={styles.stat}>
                <span className={styles.statLabel}>Anul curent</span>
                <strong className={styles.statValue}>{formatAmounts(data.totals.year)}</strong>
              </div>
              <div className={styles.stat}>
                <span className={styles.statLabel}>Perioada aleasă</span>
                <strong className={styles.statValue}>{formatAmounts(data.totals.period)}</strong>
              </div>
              <div className={styles.stat}>
                <span className={styles.statLabel}>Domenii noi</span>
                <strong className={styles.statValue}>{formatAmounts(data.totals.purchases)}</strong>
              </div>
              <div className={styles.stat}>
                <span className={styles.statLabel}>Reînnoiri</span>
                <strong className={styles.statValue}>{formatAmounts(data.totals.renewals)}</strong>
              </div>
              <div className={styles.stat}>
                <span className={styles.statLabel}>Reînnoiri estimate (12 luni)</span>
                <strong className={styles.statValue}>{formatAmounts(data.estimate.artfest)}</strong>
                <span className={styles.statHint}>eligibile; toate: {formatAmounts(data.estimate.all)}</span>
              </div>
            </div>
          </section>

          <div className={styles.two}>
            <section className={`${styles.card} ${styles.alignTop}`} aria-labelledby="fin-vendor">
              <h2 id="fin-vendor" className={styles.h2}>Pe furnizor</h2>
              {data.byVendor.length === 0 ? (
                <p className={styles.muted}>Niciun cost în perioadă.</p>
              ) : (
                <ul className={styles.list}>
                  {data.byVendor.map((v) => (
                    <li key={v.vendorId}>
                      <span>
                        <strong>{v.vendorName}</strong> · {formatAmounts(v.amounts)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className={`${styles.card} ${styles.alignTop}`} aria-labelledby="fin-plan">
              <h2 id="fin-plan" className={styles.h2}>Pe abonament</h2>
              {data.byPlan.length === 0 ? (
                <p className={styles.muted}>Niciun cost în perioadă.</p>
              ) : (
                <ul className={styles.list}>
                  {data.byPlan.map((p) => (
                    <li key={p.planCode}>
                      <span>
                        <strong>{p.planCode.charAt(0).toUpperCase() + p.planCode.slice(1)}</strong> · {formatAmounts(p.amounts)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          <section className={styles.card} aria-labelledby="fin-docs">
            <h2 id="fin-docs" className={styles.h2}>Fără documente justificative ({data.missingDocs.length})</h2>
            {data.missingDocs.length === 0 ? (
              <p className={styles.muted}>Toate costurile au documente.</p>
            ) : (
              <ul className={styles.list}>
                {data.missingDocs.map((m) => (
                  <li key={m.costId}>
                    <span>
                      <button type="button" className={styles.link} onClick={() => openDomain(m.domainId)}>
                        {m.hostname}
                      </button>{" "}
                      · {m.kind === "PURCHASE" ? "achiziție" : "reînnoire"} · {formatAmount(m.amountCents, m.currency)} · <Pill tone={DOCS_TONES[m.docsStatus]}>{DOCS_LABELS[m.docsStatus]}</Pill>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={styles.card} aria-labelledby="fin-upcoming">
            <h2 id="fin-upcoming" className={styles.h2}>Reînnoiri în următoarele 12 luni</h2>
            {data.upcoming.length === 0 ? (
              <p className={styles.muted}>Nicio reînnoire în următoarele 12 luni.</p>
            ) : (
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Domeniu</th>
                      <th>Furnizor</th>
                      <th>Expiră</th>
                      <th>Cost estimat</th>
                      <th>Eligibilitate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.upcoming.map((u) => (
                      <tr key={u.domainId}>
                        <td data-label="Domeniu">
                          <button type="button" className={styles.link} onClick={() => openDomain(u.domainId)}>
                            {u.hostname}
                          </button>
                        </td>
                        <td data-label="Furnizor">{u.vendorName}</td>
                        <td data-label="Expiră">{formatDate(u.expiresAt)}</td>
                        <td data-label="Cost estimat">{u.estimatedCents !== null ? formatAmount(u.estimatedCents, u.currency) : "—"}</td>
                        <td data-label="Eligibilitate">
                          <Pill tone={RENEWAL_TONES[u.eligibility]}>{RENEWAL_LABELS[u.eligibility]}</Pill>
                          <span className={styles.sub}>{u.reason}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}
