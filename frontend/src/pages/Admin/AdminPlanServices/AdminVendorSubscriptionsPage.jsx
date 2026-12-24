// src/pages/Admin/AdminPlanServices/AdminVendorSubscriptionsPage.jsx
//
// Admin „Abonamente furnizori”: rezumat (abonați, MRR echivalent, încasări pe perioadă, rambursări),
// tabelul abonaților Pro/Business și fișa fiecărui furnizor.
// Statusul vine din Stripe (sincronizare): Adminul NU îl schimbă și NU marchează plăți ca achitate.
// Backend: backend/src/routes/adminPlanServicesRoutes.js.

import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { X } from "lucide-react";
import { api } from "../../../lib/api";
import styles from "./AdminPlanServices.module.css";
import {
  DOMAIN_OPTIONS,
  DOMAIN_STATUS_LABELS,
  PERIOD_OPTIONS,
  PLAN_OPTIONS,
  SUB_STATUS_OPTIONS,
  addDays,
  bucharestToIso,
  buildQuery,
  errorMessage,
  formatDate,
  formatDateTime,
  formatMoney,
  localParts,
  periodLabel,
} from "./adminPlanServicesView.js";

const BASE = "/api/admin/vendor-subscriptions";
const STATUS_TONES = { active: "ok", grace: "bad", past_due: "bad", canceling: "warn", canceled: "", expired: "" };
const DOMAIN_TONES = { OPEN: "warn", IN_PROGRESS: "info", COMPLETED: "ok", CANCELLED: "" };
const MEETING_TONES = { SCHEDULED: "info", COMPLETED: "ok", NO_ANSWER: "warn", CANCELLED: "" };

function Stat({ label, value, hint }) {
  return (
    <div className={styles.stat}>
      <span className={styles.statLabel}>{label}</span>
      <strong className={styles.statValue}>{value}</strong>
      {hint ? <span className={styles.statHint}>{hint}</span> : null}
    </div>
  );
}

const Select = ({ label, value, options, onChange }) => (
  <label className={styles.field}>
    {label}
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  </label>
);

function Summary({ summary }) {
  if (!summary) return null;
  const c = summary.counts;
  return (
    <section className={styles.card} aria-labelledby="subs-summary">
      <h2 id="subs-summary" className={styles.h2}>Rezumat</h2>
      <div className={styles.stats}>
        <Stat label="Basic (gratuit)" value={c.basic} />
        <Stat label="Pro activ" value={c.pro} />
        <Stat label="Business activ" value={c.business} />
        <Stat label="Lunar / anual" value={`${c.monthly} / ${c.yearly}`} />
        <Stat label="Cu ofertă promoțională" value={c.promotional} />
        <Stat label="Plăți eșuate" value={c.failedPayments} hint="în perioada de grație" />
        <Stat label="Anulări programate" value={c.cancelScheduled} />
        <Stat label="Expirate" value={c.expired} hint="au plătit, acum pe Basic" />
        <Stat
          label="Venit lunar echivalent (MRR)"
          value={formatMoney(summary.recurring.mrrCents)}
          hint={`${formatMoney(summary.recurring.mrrWithCancelingCents)} cu anulările programate`}
        />
      </div>
      <p className={styles.muted}>{summary.recurring.note}</p>
    </section>
  );
}

function monthStart() {
  const { ymd } = localParts(Date.now());
  return `${ymd.slice(0, 8)}01`;
}

function Collections() {
  const [range, setRange] = useState(() => ({ from: monthStart(), to: localParts(Date.now()).ymd }));
  const [state, setState] = useState({ loading: true });

  const load = useCallback(async () => {
    setState({ loading: true });
    try {
      const from = bucharestToIso(range.from, "00:00");
      const to = bucharestToIso(addDays(range.to, 1), "00:00");
      const { collections } = await api(`${BASE}/collections?${buildQuery({ from, to })}`);
      setState({ data: collections });
    } catch (e) {
      setState({ error: errorMessage(e, "Nu am putut citi încasările din Stripe.") });
    }
  }, [range]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section className={styles.card} aria-labelledby="subs-collections">
      <div className={styles.cardHead}>
        <h2 id="subs-collections" className={styles.h2}>Încasări în perioadă</h2>
        <div className={styles.filters} style={{ flex: "0 1 420px" }}>
          <label className={styles.field}>
            De la
            <input type="date" value={range.from} max={range.to} onChange={(e) => e.target.value && setRange((r) => ({ ...r, from: e.target.value }))} />
          </label>
          <label className={styles.field}>
            Până la
            <input type="date" value={range.to} min={range.from} onChange={(e) => e.target.value && setRange((r) => ({ ...r, to: e.target.value }))} />
          </label>
        </div>
      </div>
      {state.loading && <p className={styles.muted}>Se citesc datele din Stripe…</p>}
      {state.error && <p className={styles.error} role="alert">{state.error}</p>}
      {state.data && (
        <>
          <div className={styles.stats}>
            <Stat label="Încasat" value={formatMoney(state.data.collectedCents)} hint={`${state.data.invoices} facturi plătite`} />
            <Stat label="Rambursat" value={formatMoney(state.data.refundedCents)} hint={`${state.data.refunds} rambursări`} />
            <Stat label="Net" value={formatMoney(state.data.netCents)} />
          </div>
          <p className={styles.muted}>{state.data.note} Separat de venitul lunar echivalent.</p>
        </>
      )}
    </section>
  );
}

const SORT_COLUMNS = { vendor: "Furnizor", plan: "Plan", status: "Status", price: "Preț", lastPayment: "Ultima plată", next: "Următoarea plată / expirare" };

function SortHead({ col, query, setQuery }) {
  const active = query.sort === col;
  const next = active && query.dir === "desc" ? "asc" : "desc";
  return (
    <th aria-sort={active ? (query.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" onClick={() => setQuery((q) => ({ ...q, sort: col, dir: next, page: 1 }))}>
        {SORT_COLUMNS[col]} {active ? (query.dir === "asc" ? "↑" : "↓") : ""}
      </button>
    </th>
  );
}

export default function AdminVendorSubscriptionsPage() {
  const [summary, setSummary] = useState(null);
  const [query, setQuery] = useState({ q: "", plan: "", status: "", period: "", promo: "", domain: "", sort: "created", dir: "desc", page: 1 });
  const [search, setSearch] = useState("");
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  // ?vendor=<id>: deschide direct fișa (link din „Administrare domenii”)
  const [searchParams] = useSearchParams();
  const [openVendor, setOpenVendor] = useState(() => searchParams.get("vendor") || null);
  const [reconcile, setReconcile] = useState(null);

  const loadSummary = useCallback(() => api(`${BASE}/summary`).then(setSummary).catch((e) => setError(errorMessage(e))), []);
  const loadList = useCallback(async () => {
    try {
      setList(await api(`${BASE}?${buildQuery(query)}`));
      setError("");
    } catch (e) {
      setError(errorMessage(e, "Nu am putut încărca abonamentele."));
    }
  }, [query]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);
  useEffect(() => {
    loadList();
  }, [loadList]);
  // căutarea pornește după o scurtă pauză de tastare
  useEffect(() => {
    const t = setTimeout(() => setQuery((q) => (q.q === search ? q : { ...q, q: search, page: 1 })), 300);
    return () => clearTimeout(t);
  }, [search]);

  const set = (key) => (value) => setQuery((q) => ({ ...q, [key]: value, page: 1 }));

  async function runReconcile() {
    setReconcile({ busy: true });
    try {
      const r = await api(`${BASE}/reconcile-domains`, { method: "POST" });
      setReconcile({ text: `Verificare încheiată: ${r.checked ?? 0} abonamente verificate, ${r.created ?? 0} solicitări de domeniu create.` });
      loadList();
    } catch (e) {
      setReconcile({ error: errorMessage(e) });
    }
  }

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.h1}>Abonamente furnizori</h1>
          <p className={styles.muted}>
            Abonații Pro și Business. Statusul și plățile vin din Stripe: nu se modifică manual. Configurarea planurilor rămâne în{" "}
            <Link to="/admin/vendor-plans">Abonamente</Link>.
          </p>
        </div>
        <div className={styles.actions}>
          <Link className={styles.btn} to="/admin/meetings">Întâlniri și programări</Link>
          <button type="button" className={styles.btn} disabled={reconcile?.busy} onClick={runReconcile}>
            Verifică solicitările de domeniu
          </button>
        </div>
      </header>

      {reconcile?.text && <p className={styles.ok} role="status">{reconcile.text}</p>}
      {reconcile?.error && <p className={styles.error} role="alert">{reconcile.error}</p>}
      {list && list.planServicesReady === false && (
        <p className={styles.notice}>
          Migrația pentru domenii și programări nu este aplicată: abonamentele se văd, dar solicitările de domeniu, discuțiile și notițele nu sunt disponibile.
        </p>
      )}

      <Summary summary={summary} />
      <Collections />

      <section className={styles.card} aria-labelledby="subs-table">
        <h2 id="subs-table" className={styles.h2}>Abonați {list ? `(${list.total})` : ""}</h2>
        <div className={styles.filters}>
          <label className={styles.field} style={{ flexBasis: 240 }}>
            Caută
            <input type="search" value={search} placeholder="Furnizor, magazin sau email" onChange={(e) => setSearch(e.target.value)} />
          </label>
          <Select label="Plan" value={query.plan} options={PLAN_OPTIONS} onChange={set("plan")} />
          <Select label="Status" value={query.status} options={SUB_STATUS_OPTIONS} onChange={set("status")} />
          <Select label="Perioadă" value={query.period} options={PERIOD_OPTIONS} onChange={set("period")} />
          <Select label="Domeniu" value={query.domain} options={DOMAIN_OPTIONS} onChange={set("domain")} />
          <label className={styles.check}>
            <input type="checkbox" checked={query.promo === "1"} onChange={(e) => set("promo")(e.target.checked ? "1" : "")} />
            Doar cu ofertă
          </label>
        </div>

        {error && <p className={styles.error} role="alert">{error}</p>}
        {!list ? (
          <p className={styles.muted}>Se încarcă…</p>
        ) : list.items.length === 0 ? (
          <p className={styles.muted}>Niciun abonat nu corespunde filtrelor.</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <SortHead col="vendor" query={query} setQuery={setQuery} />
                  <th>Magazin</th>
                  <SortHead col="plan" query={query} setQuery={setQuery} />
                  <SortHead col="status" query={query} setQuery={setQuery} />
                  <SortHead col="price" query={query} setQuery={setQuery} />
                  <SortHead col="lastPayment" query={query} setQuery={setQuery} />
                  <SortHead col="next" query={query} setQuery={setQuery} />
                  <th>Domeniu</th>
                  <th>Discuție</th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((r) => (
                  <tr key={r.vendorId}>
                    <td data-label="Furnizor">
                      <button type="button" className={styles.link} onClick={() => setOpenVendor(r.vendorId)}>
                        {r.vendorName}
                      </button>
                      <span className={styles.sub}>{r.email}</span>
                    </td>
                    <td data-label="Magazin">{r.stores.join(", ") || "—"}</td>
                    <td data-label="Plan">
                      {r.planName}
                      <span className={styles.sub}>{periodLabel(r.period)}</span>
                    </td>
                    <td data-label="Status">
                      <span className={styles.pill} data-tone={STATUS_TONES[r.status]}>{r.statusLabel}</span>
                    </td>
                    <td data-label="Preț efectiv">
                      {formatMoney(r.priceCents, r.currency)}/{r.period === "year" ? "an" : "lună"}
                      {r.promotional && <span className={styles.sub}>ofertă de lansare</span>}
                    </td>
                    <td data-label="Ultima plată">{formatDate(r.lastPaidAt)}</td>
                    <td data-label={r.nextKind === "payment" ? "Următoarea plată" : "Expiră"}>
                      {formatDate(r.nextDate)}
                      <span className={styles.sub}>{r.nextKind === "payment" ? "reînnoire" : "expirare"}</span>
                    </td>
                    <td data-label="Domeniu">
                      <span className={styles.pill} data-tone={DOMAIN_TONES[r.domainStatus] || ""}>{r.domainStatusLabel}</span>
                    </td>
                    <td data-label="Discuție">
                      <span className={styles.pill} data-tone={MEETING_TONES[r.meetingStatus] || ""}>{r.meetingLabel}</span>
                      {r.meetingAt && <span className={styles.sub}>{formatDateTime(r.meetingAt)}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list && list.pages > 1 && (
          <div className={styles.pager}>
            <span>
              Pagina {list.page} din {list.pages}
            </span>
            <div className={styles.actions}>
              <button type="button" className={styles.btn} disabled={list.page <= 1} onClick={() => setQuery((q) => ({ ...q, page: list.page - 1 }))}>
                Înapoi
              </button>
              <button type="button" className={styles.btn} disabled={list.page >= list.pages} onClick={() => setQuery((q) => ({ ...q, page: list.page + 1 }))}>
                Înainte
              </button>
            </div>
          </div>
        )}
      </section>

      {openVendor && (
        <VendorDrawer
          vendorId={openVendor}
          onClose={() => setOpenVendor(null)}
          onChanged={() => {
            loadList();
            loadSummary();
          }}
        />
      )}
    </div>
  );
}

/* ---------- fișa furnizorului ---------- */

function VendorDrawer({ vendorId, onClose, onChanged }) {
  const [detail, setDetail] = useState(null);
  const [payments, setPayments] = useState(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  const load = useCallback(async () => {
    try {
      setDetail(await api(`${BASE}/${encodeURIComponent(vendorId)}`));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [vendorId]);

  useEffect(() => {
    load();
    api(`${BASE}/${encodeURIComponent(vendorId)}/payments`)
      .then(setPayments)
      .catch((e) => setPayments({ error: errorMessage(e, "Nu am putut citi plățile din Stripe.") }));
  }, [load, vendorId]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function act(fn, okText) {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
      setMessage({ ok: true, text: okText });
      await load();
      onChanged?.();
    } catch (e) {
      setMessage({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  const addNote = () =>
    act(async () => {
      await api(`${BASE}/${encodeURIComponent(vendorId)}/notes`, { method: "POST", body: { body: note } });
      setNote("");
    }, "Notița a fost salvată.");

  const s = detail?.subscription;
  const maxDomains = s?.planCode === "business" ? 3 : s?.planCode === "pro" ? 1 : 0;

  return (
    <div className={styles.backdrop} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <aside className={styles.drawer} role="dialog" aria-modal="true" aria-labelledby="vendor-drawer-title">
        <div className={styles.drawerHead}>
          <div>
            <h2 id="vendor-drawer-title" className={styles.h1}>{detail?.vendor.displayName || "Furnizor"}</h2>
            {detail && <p className={styles.muted}>Cont creat {formatDate(detail.vendor.createdAt)} · {detail.counts.stores} magazine · {detail.counts.products} produse</p>}
          </div>
          <button type="button" className={styles.btn} onClick={onClose} aria-label="Închide fișa">
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {error && <p className={styles.error} role="alert">{error}</p>}
        {message && <p className={message.ok ? styles.ok : styles.error} role={message.ok ? "status" : "alert"}>{message.text}</p>}
        {!detail && !error && <p className={styles.muted}>Se încarcă…</p>}

        {detail && (
          <>
            <div className={styles.two}>
              <section className={styles.card}>
                <h3 className={styles.h3}>Contact</h3>
                <dl className={styles.facts}>
                  <dt>Nume</dt>
                  <dd>{detail.vendor.contact.name || "—"}</dd>
                  <dt>Email</dt>
                  <dd>{detail.vendor.contact.email || "—"}</dd>
                  <dt>Telefon</dt>
                  <dd>{detail.vendor.contact.phone || "—"}</dd>
                  <dt>Cont</dt>
                  <dd>{detail.vendor.contact.accountStatus || "—"}</dd>
                </dl>
              </section>
              <section className={styles.card}>
                <h3 className={styles.h3}>Firmă</h3>
                {detail.vendor.company ? (
                  <dl className={styles.facts}>
                    <dt>Denumire</dt>
                    <dd>{detail.vendor.company.companyName || detail.vendor.company.vendorName || "—"}</dd>
                    <dt>Formă</dt>
                    <dd>{detail.vendor.company.legalType || "—"}</dd>
                    <dt>CUI</dt>
                    <dd>{detail.vendor.company.cui || "—"}</dd>
                    <dt>Reg. Com.</dt>
                    <dd>{detail.vendor.company.regCom || "—"}</dd>
                    <dt>Adresă</dt>
                    <dd>{detail.vendor.company.address || "—"}</dd>
                  </dl>
                ) : (
                  <p className={styles.muted}>Datele de facturare nu sunt completate.</p>
                )}
              </section>
            </div>

            <section className={styles.card}>
              <h3 className={styles.h3}>Abonament</h3>
              {s.status === "free" ? (
                <p className={styles.muted}>Basic (gratuit) în prezent.</p>
              ) : (
                <dl className={styles.facts}>
                  <dt>Plan</dt>
                  <dd>
                    {s.planName} · {periodLabel(s.period)} <span className={styles.pill} data-tone={STATUS_TONES[s.status]}>{s.statusLabel}</span>
                  </dd>
                  <dt>Preț efectiv</dt>
                  <dd>
                    {formatMoney(s.priceCents, s.currency)}
                    {s.regularPriceCents != null && s.regularPriceCents !== s.priceCents && ` (preț standard ${formatMoney(s.regularPriceCents, s.currency)})`}
                  </dd>
                  {s.offer && (
                    <>
                      <dt>Ofertă</dt>
                      <dd>
                        Oferta de lansare{s.offer.endsAt ? `, valabilă până la ${formatDate(s.offer.endsAt)}` : ""}
                        {s.planCode !== "pro" || s.period !== "month" ? " (nu se aplică acestui plan)" : ""}
                      </dd>
                    </>
                  )}
                  <dt>Început</dt>
                  <dd>{formatDate(s.startAt)}</dd>
                  <dt>Plătit până la</dt>
                  <dd>{formatDate(s.paidThrough)}</dd>
                  <dt>Ultima plată</dt>
                  <dd>{formatDate(s.lastPaidAt)}</dd>
                  {s.openInvoice && (
                    <>
                      <dt>Factură neachitată</dt>
                      <dd>Stripe reîncearcă automat; furnizorul își poate actualiza cardul.</dd>
                    </>
                  )}
                  {s.scheduledChange && (
                    <>
                      <dt>Schimbare programată</dt>
                      <dd>
                        {s.scheduledChange.planName} de la {formatDate(s.scheduledChange.effectiveAt)}
                      </dd>
                    </>
                  )}
                </dl>
              )}
              {detail.history.length > 0 && (
                <>
                  <h3 className={styles.h3}>Istoric</h3>
                  <ul className={styles.list}>
                    {detail.history.map((h, i) => (
                      <li key={i}>
                        <span>
                          <strong>{formatDate(h.at)}</strong> · {h.label}
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>

            <section className={styles.card}>
              <h3 className={styles.h3}>Plăți și facturi</h3>
              {!payments ? (
                <p className={styles.muted}>Se citesc plățile din Stripe…</p>
              ) : payments.error ? (
                <p className={styles.error}>{payments.error}</p>
              ) : payments.payments.length === 0 && payments.fiscalInvoices.length === 0 ? (
                <p className={styles.muted}>Nicio plată înregistrată.</p>
              ) : (
                <ul className={styles.list}>
                  {payments.payments.map((p) => (
                    <li key={p.id}>
                      <span>
                        <strong>{formatDate(p.date)}</strong> · {formatMoney(p.amountCents, p.currency)} ·{" "}
                        <span className={styles.pill} data-tone={p.status === "paid" ? "ok" : "bad"}>
                          {p.status === "paid" ? "Plătită" : p.status === "open" ? "Neachitată" : "Nerecuperabilă"}
                        </span>
                      </span>
                      <span className={styles.sub}>
                        {p.number || p.id}
                        {p.fiscalInvoice ? ` · factură fiscală ${p.fiscalInvoice.series || ""}${p.fiscalInvoice.number || ""}` : ""}
                        {p.url && (
                          <>
                            {" · "}
                            <a href={p.url} target="_blank" rel="noreferrer noopener">
                              Factura Stripe
                            </a>
                          </>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className={styles.card}>
              <h3 className={styles.h3}>Magazine</h3>
              {detail.stores.length === 0 ? (
                <p className={styles.muted}>Furnizorul nu are încă un magazin.</p>
              ) : (
                <ul className={styles.list}>
                  {detail.stores.map((st) => (
                    <li key={st.id}>
                      <span>
                        <strong>{st.name || "Fără nume"}</strong> · {st.products} produse · {st.isActive ? "activ" : "inactiv"}
                      </span>
                      <span className={styles.sub}>
                        Magazin independent:{" "}
                        {!detail.independentStoresAvailable ? "indisponibil (migrație neaplicată)" : st.independentStore ? `${st.independentStore.status}${st.independentStore.publishedAt ? `, publicat ${formatDate(st.independentStore.publishedAt)}` : ""}` : "neînceput"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {detail.planServicesReady ? (
              <>
                <DomainRequests detail={detail} maxDomains={maxDomains} busy={busy} act={act} vendorId={vendorId} />

                <section className={styles.card}>
                  <div className={styles.cardHead}>
                    <h3 className={styles.h3}>Discuții telefonice</h3>
                    <Link className={styles.btn} to={`/admin/meetings?vendorId=${encodeURIComponent(vendorId)}`}>
                      Programează sau gestionează
                    </Link>
                  </div>
                  {detail.meetings.length === 0 ? (
                    <p className={styles.muted}>Nicio discuție programată.</p>
                  ) : (
                    <ul className={styles.list}>
                      {detail.meetings.map((m) => (
                        <li key={m.id}>
                          <span>
                            <strong>{formatDateTime(m.startsAt)}</strong> · <span className={styles.pill} data-tone={MEETING_TONES[m.status]}>{m.statusLabel}</span> · {m.phone}
                          </span>
                          {m.cancelReason && <span className={styles.sub}>Motiv anulare: {m.cancelReason}</span>}
                          {m.internalNotes && <span className={styles.sub}>Notițe: {m.internalNotes}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className={styles.card}>
                  <h3 className={styles.h3}>Notițe interne</h3>
                  <p className={styles.muted}>Vizibile doar pentru echipa Artfest.</p>
                  <label className={styles.field}>
                    Notiță nouă
                    <textarea value={note} maxLength={5000} onChange={(e) => setNote(e.target.value)} />
                  </label>
                  <div className={styles.actions}>
                    <button type="button" className={styles.primary} disabled={busy || !note.trim()} onClick={addNote}>
                      Salvează notița
                    </button>
                  </div>
                  {detail.notes.length > 0 && (
                    <ul className={styles.list}>
                      {detail.notes.map((n) => (
                        <li key={n.id}>
                          <span className={styles.sub}>{formatDateTime(n.createdAt)}</span>
                          <span style={{ whiteSpace: "pre-wrap" }}>{n.body}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            ) : (
              <p className={styles.notice}>Domeniile, discuțiile și notițele apar după aplicarea migrației.</p>
            )}

            <section className={styles.card}>
              <h3 className={styles.h3}>Credite AI</h3>
              {detail.aiCredits.wallet ? (
                <dl className={styles.facts}>
                  <dt>Alocare lunară</dt>
                  <dd>
                    {detail.aiCredits.wallet.monthlyAllowance} credite ({detail.aiCredits.wallet.planCode || "basic"}, {detail.aiCredits.wallet.period || "—"})
                  </dd>
                  <dt>Sold lunar</dt>
                  <dd>{detail.aiCredits.wallet.monthly}</dd>
                  <dt>Bonus / cumpărate</dt>
                  <dd>
                    {detail.aiCredits.wallet.bonus} / {detail.aiCredits.wallet.purchased}
                  </dd>
                  {detail.aiCredits.wallet.deficit > 0 && (
                    <>
                      <dt>Deficit</dt>
                      <dd>{detail.aiCredits.wallet.deficit}</dd>
                    </>
                  )}
                  <dt>Actualizat</dt>
                  <dd>{formatDateTime(detail.aiCredits.wallet.updatedAt)}</dd>
                </dl>
              ) : null}
              {detail.aiCredits.note && <p className={styles.muted}>{detail.aiCredits.note}</p>}
              <p className={styles.muted}>
                Consumul detaliat este în <Link to="/admin/ai-usage">Consum AI</Link>.
              </p>
            </section>
          </>
        )}
      </aside>
    </div>
  );
}

function DomainRequests({ detail, maxDomains, busy, act, vendorId }) {
  const [drafts, setDrafts] = useState({});
  const draftOf = (r) => drafts[r.id] || { status: r.status, configuredDomain: r.configuredDomain || "", preferredDomain: r.preferredDomain || "", serviceId: r.store?.id || "" };
  const setDraft = (r, patch) => setDrafts((d) => ({ ...d, [r.id]: { ...draftOf(r), ...patch } }));

  const save = (r) => {
    const d = draftOf(r);
    return act(async () => {
      await api(`/api/admin/domain-requests/${encodeURIComponent(r.id)}`, {
        method: "PATCH",
        body: { status: d.status, configuredDomain: d.configuredDomain || null, preferredDomain: d.preferredDomain || null, serviceId: d.serviceId || null },
      });
      setDrafts((all) => ({ ...all, [r.id]: undefined }));
    }, "Solicitarea de domeniu a fost actualizată.");
  };

  const canAdd = detail.subscription.planCode === "business" && detail.domainRequests.length < maxDomains;

  return (
    <section className={styles.card}>
      <div className={styles.cardHead}>
        <h3 className={styles.h3}>Domenii</h3>
        {canAdd && (
          <button
            type="button"
            className={styles.btn}
            disabled={busy}
            onClick={() => act(() => api(`${BASE}/${encodeURIComponent(vendorId)}/domain-requests`, { method: "POST", body: {} }), "Solicitarea suplimentară a fost adăugată.")}
          >
            Adaugă domeniu (Business, max. {maxDomains})
          </button>
        )}
      </div>
      <p className={styles.muted}>
        Domeniile nu se cumpără automat. Pro: 1 domeniu .ro; Business: maximum 3, câte unul pe magazin. Achiziția, conectarea tehnică,
        costurile și reînnoirile: <Link to={`/admin/domains?vendor=${encodeURIComponent(vendorId)}`}>Administrare domenii</Link>.
      </p>
      {detail.domainRequests.length === 0 ? (
        <p className={styles.muted}>Nicio solicitare de domeniu.</p>
      ) : (
        <ul className={styles.list}>
          {detail.domainRequests.map((r) => {
            const d = draftOf(r);
            return (
              <li key={r.id}>
                <span>
                  <strong>Domeniul {r.slot}</strong> · creat {formatDate(r.createdAt)} ·{" "}
                  <span className={styles.pill} data-tone={DOMAIN_TONES[r.status]}>{r.statusLabel}</span>
                </span>
                <div className={styles.row}>
                  <label className={styles.field}>
                    Stare
                    <select value={d.status} onChange={(e) => setDraft(r, { status: e.target.value })}>
                      {Object.entries(DOMAIN_STATUS_LABELS).map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className={styles.field}>
                    Magazin
                    <select value={d.serviceId} onChange={(e) => setDraft(r, { serviceId: e.target.value })}>
                      <option value="">Neasociat</option>
                      {detail.stores.map((st) => (
                        <option key={st.id} value={st.id}>
                          {st.name || st.id}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className={styles.row}>
                  <label className={styles.field}>
                    Domeniu preferat
                    <input value={d.preferredDomain} onChange={(e) => setDraft(r, { preferredDomain: e.target.value })} />
                  </label>
                  <label className={styles.field}>
                    Domeniu configurat
                    <input value={d.configuredDomain} onChange={(e) => setDraft(r, { configuredDomain: e.target.value })} />
                  </label>
                  <button type="button" className={styles.primary} disabled={busy || !drafts[r.id]} onClick={() => save(r)}>
                    Salvează
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
