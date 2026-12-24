// src/pages/Vendor/StoreCustomers/StoreCustomersPage.jsx
//
// „Clienții mei”: clienții cu cont ai magazinelor independente (Business), separat pe magazin. Doar citire.
// Backend: GET /api/vendors/me/store-customers (?storeId=&q=&page=) și /:customerId. Valoarea comenzilor = comenzi
// neanulate minus rambursările reușite; comenzile fără cont nu sunt atribuite clienților.
import { useCallback, useEffect, useState } from "react";
import { api } from "../../../lib/api.js";
import s from "./StoreCustomers.module.css";

const money = (cents) => `${(Number(cents || 0) / 100).toLocaleString("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} lei`;
const day = (d) => (d ? new Date(d).toLocaleDateString("ro-RO") : "—");
const STATUS = { PENDING: "În așteptare", PAID: "Plătită", FULFILLED: "Finalizată", CANCELLED: "Anulată" };

function CustomerDetail({ id, onBack }) {
  const [state, setState] = useState({ status: "loading", data: null });
  useEffect(() => {
    api(`/api/vendors/me/store-customers/${encodeURIComponent(id)}`)
      .then((data) => setState({ status: "ready", data }))
      .catch(() => setState({ status: "error", data: null }));
  }, [id]);
  if (state.status === "loading") return <p>Se încarcă…</p>;
  if (state.status === "error") return <p className={s.error}>Clientul nu a putut fi încărcat.</p>;
  const { customer, orders } = state.data;
  return (
    <section className={s.page} aria-label="Detalii client">
      <button type="button" className={s.back} onClick={onBack}>
        ← Înapoi la clienți
      </button>
      <h2 className={s.title}>{customer.name}</h2>
      <p className={s.lead}>
        {customer.email}
        {customer.phone ? ` · ${customer.phone}` : ""} · înregistrat la {day(customer.registeredAt)}
      </p>
      <div className={s.stats}>
        <span>Comenzi: <strong>{customer.ordersCount}</strong></span>
        <span>Anulate: <strong>{customer.cancelledCount}</strong></span>
        <span>Valoare: <strong>{money(customer.valueCents)}</strong></span>
        {customer.refundedCents ? <span>Rambursat: <strong>{money(customer.refundedCents)}</strong></span> : null}
        <span>Ultima comandă: <strong>{day(customer.lastOrderAt)}</strong></span>
      </div>
      <div className={s.tableWrap} style={{ display: "block" }}>
        <table className={s.table}>
          <thead>
            <tr>
              <th>Comanda</th>
              <th>Data</th>
              <th>Stare</th>
              <th className={s.num}>Total</th>
              <th className={s.num}>Rambursat</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.id}>
                <td><a href={`/vendor/orders/${encodeURIComponent(o.id)}`}>#{o.orderNumber || o.id}</a></td>
                <td>{day(o.createdAt)}</td>
                <td>{STATUS[o.status] || o.status}</td>
                <td className={s.num}>{money(o.totalCents)}</td>
                <td className={s.num}>{o.refundedCents ? money(o.refundedCents) : "—"}</td>
              </tr>
            ))}
            {!orders.length ? (
              <tr>
                <td colSpan={5} className={s.muted}>Nicio comandă plasată din cont.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function StoreCustomersPage() {
  const [filters, setFilters] = useState({ storeId: "", q: "", page: 1 });
  const [query, setQuery] = useState("");
  const [state, setState] = useState({ status: "loading", data: null });
  const [selected, setSelected] = useState(null);

  const load = useCallback(() => {
    const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v !== "" && v != null)).toString();
    setState((st) => ({ ...st, status: "loading" }));
    api(`/api/vendors/me/store-customers${qs ? `?${qs}` : ""}`)
      .then((data) => setState({ status: "ready", data }))
      .catch((e) => setState({ status: e?.status === 404 ? "unavailable" : "error", data: null }));
  }, [filters]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    const t = setTimeout(() => setFilters((f) => (f.q === query ? f : { ...f, q: query, page: 1 })), 300);
    return () => clearTimeout(t);
  }, [query]);

  if (selected) return <CustomerDetail id={selected} onBack={() => setSelected(null)} />;
  const data = state.data;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <main className={s.page}>
      <h1 className={s.title}>Clienții mei</h1>
      <p className={s.lead}>Clienții care și-au creat cont pe magazinele tale independente. Fiecare magazin are propria bază de clienți.</p>
      {state.status === "unavailable" ? <p className={s.notice}>Conturile de client pentru magazinele independente nu sunt încă disponibile.</p> : null}
      {data && !data.business ? (
        <p className={s.notice}>Conturile noi de client sunt disponibile pe planul Business. Clienții existenți și istoricul lor rămân vizibili aici.</p>
      ) : null}
      {data ? (
        <div className={s.filters}>
          <input type="search" placeholder="Caută după nume, email sau telefon" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Caută clienți" />
          {data.stores.length > 1 ? (
            <select value={filters.storeId} onChange={(e) => setFilters((f) => ({ ...f, storeId: e.target.value, page: 1 }))} aria-label="Magazin">
              <option value="">Toate magazinele</option>
              {data.stores.map((st) => (
                <option key={st.serviceId} value={st.serviceId}>
                  {st.name}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      ) : null}
      {state.status === "error" ? <p className={s.error}>Clienții nu au putut fi încărcați.</p> : null}
      {state.status === "loading" && !data ? <p>Se încarcă…</p> : null}
      {data ? (
        <>
          <div className={s.tableWrap}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th>Client</th>
                  <th>Contact</th>
                  {data.stores.length > 1 ? <th>Magazin</th> : null}
                  <th>Înregistrat</th>
                  <th className={s.num}>Comenzi</th>
                  <th className={s.num}>Valoare</th>
                  <th>Ultima comandă</th>
                </tr>
              </thead>
              <tbody>
                {data.customers.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <button type="button" className={s.rowButton} onClick={() => setSelected(c.id)}>
                        {c.name}
                      </button>
                    </td>
                    <td>
                      {c.email}
                      {c.phone ? <div className={s.muted}>{c.phone}</div> : null}
                    </td>
                    {data.stores.length > 1 ? <td>{c.storeName}</td> : null}
                    <td>{day(c.registeredAt)}</td>
                    <td className={s.num}>
                      {c.ordersCount}
                      {c.cancelledCount ? <div className={s.muted}>+{c.cancelledCount} anulate</div> : null}
                    </td>
                    <td className={s.num}>{money(c.valueCents)}</td>
                    <td>{day(c.lastOrderAt)}</td>
                  </tr>
                ))}
                {!data.customers.length ? (
                  <tr>
                    <td colSpan={7} className={s.muted}>Niciun client găsit.</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          <div className={s.cards}>
            {data.customers.map((c) => (
              <article key={c.id} className={s.card}>
                <button type="button" className={s.rowButton} onClick={() => setSelected(c.id)}>
                  {c.name}
                </button>
                <span className={s.muted}>{c.email}{c.phone ? ` · ${c.phone}` : ""}</span>
                {data.stores.length > 1 ? <span className={s.muted}>{c.storeName}</span> : null}
                <span>
                  {c.ordersCount} comenzi · {money(c.valueCents)} · ultima: {day(c.lastOrderAt)}
                </span>
              </article>
            ))}
            {!data.customers.length ? <p className={s.muted}>Niciun client găsit.</p> : null}
          </div>
          {pages > 1 ? (
            <div className={s.pager}>
              <button type="button" disabled={filters.page <= 1} onClick={() => setFilters((f) => ({ ...f, page: f.page - 1 }))}>
                Înapoi
              </button>
              <span>
                Pagina {filters.page} din {pages}
              </span>
              <button type="button" disabled={filters.page >= pages} onClick={() => setFilters((f) => ({ ...f, page: f.page + 1 }))}>
                Înainte
              </button>
            </div>
          ) : null}
          <p className={s.muted}>Valoarea include comenzile neanulate, minus rambursările. Comenzile plasate fără cont nu sunt atribuite clienților.</p>
        </>
      ) : null}
    </main>
  );
}
