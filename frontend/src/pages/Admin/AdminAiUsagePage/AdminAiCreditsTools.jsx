// src/pages/Admin/AdminAiUsagePage/AdminAiCreditsTools.jsx
//
// Admin „Consum AI” -> „Credite”: credite bonus pentru un furnizor (motiv obligatoriu, istoric) și
// administrarea pachetelor de credite (denumire, credite, preț, ordine, activ/inactiv).
// Backend: /api/admin/ai-usage/credits/* (backend/src/routes/adminAiUsageRoutes.js).

import { useCallback, useEffect, useState } from "react";
import { api } from "../../../lib/api";
import { PURCHASE_BLOCKER_LABELS } from "../../../features/aiCredits/aiCreditsView.js";
import styles from "./AdminAiUsagePage.module.css";
import { formatDateTime, formatInt, packFormErrors, packToForm, formToPack } from "./aiUsageView.js";

const BASE = "/api/admin/ai-usage/credits";
const newRequestId = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

/* ---------------- credite bonus ---------------- */

export function BonusSection({ onGranted }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [vendor, setVendor] = useState(null);
  const [detail, setDetail] = useState(null);
  const [credits, setCredits] = useState("");
  const [reason, setReason] = useState("");
  const [requestId, setRequestId] = useState(newRequestId);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (q.trim().length < 2) {
      setResults([]);
      return undefined;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        setResults((await api(`${BASE}/vendors?q=${encodeURIComponent(q.trim())}`)).vendors || []);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [q]);

  const loadDetail = useCallback(async (vendorId) => {
    try {
      setDetail(await api(`${BASE}/vendors/${encodeURIComponent(vendorId)}`));
    } catch {
      setDetail(null);
    }
  }, []);

  const pick = (v) => {
    setVendor(v);
    setResults([]);
    setQ("");
    setMessage("");
    setError("");
    loadDetail(v.vendorId);
  };

  const n = Number(credits);
  const valid = vendor && Number.isInteger(n) && n >= 1 && n <= 10000 && reason.trim().length >= 5;

  async function grant() {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const r = await api(`${BASE}/bonus`, { method: "POST", body: { vendorId: vendor.vendorId, credits: n, reason: reason.trim(), requestId } });
      setMessage(r.repeated ? "Bonusul fusese deja acordat (cerere repetată)." : `Au fost acordate ${formatInt(r.granted)} credite bonus.`);
      setCredits("");
      setReason("");
      setRequestId(newRequestId());
      loadDetail(vendor.vendorId);
      onGranted?.();
    } catch (e) {
      setError(e?.data?.message || e?.message || "Bonusul nu a putut fi acordat.");
    } finally {
      setBusy(false);
    }
  }

  const w = detail?.wallet;
  const bonusHistory = (detail?.history || []).filter((h) => h.kind === "bonus");

  return (
    <section className={styles.card}>
      <h2 className={styles.h2}>Acordă credite bonus</h2>
      <p className={styles.muted}>
        Creditele bonus se adaugă imediat, nu expiră lunar și nu compensează deficitul. Motivul e obligatoriu și rămâne în istoric.
      </p>

      <label className={styles.field}>
        <span>Caută furnizorul (nume, email sau ID)</span>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="minimum 2 caractere" autoComplete="off" />
      </label>
      {searching ? <p className={styles.muted}>Se caută…</p> : null}
      {results.length ? (
        <ul className={styles.plainList} aria-label="Rezultate">
          {results.map((r) => (
            <li key={r.vendorId}>
              <button type="button" className={styles.linkBtn} onClick={() => pick(r)}>
                {r.name || r.vendorId}
                {r.email ? ` · ${r.email}` : ""} · {formatInt(r.wallet?.available)} credite disponibile
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {vendor ? (
        <>
          <ul className={styles.statusList}>
            <li className={styles.tone_neutral}>
              <span className={styles.statusLabel}>Furnizor</span>
              <span>{detail?.name || vendor.name || vendor.vendorId}</span>
            </li>
            {w ? (
              <li className={styles.tone_neutral}>
                <span className={styles.statusLabel}>Portofel</span>
                <span>
                  disponibile {formatInt(w.available)} (lunare {formatInt(w.monthly)}, bonus {formatInt(w.bonus)}, cumpărate {formatInt(w.purchased)}) ·
                  deficit {formatInt(w.deficit)}
                  {w.exists ? "" : " · portofel încă necreat"}
                </span>
              </li>
            ) : null}
          </ul>
          <div className={styles.fields}>
            <label className={styles.field}>
              <span>Credite bonus</span>
              <input type="text" inputMode="numeric" value={credits} onChange={(e) => setCredits(e.target.value.replace(/[^\d]/g, ""))} />
            </label>
            <label className={styles.field}>
              <span>Motiv (obligatoriu, minimum 5 caractere)</span>
              <textarea rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
          </div>
          <div className={styles.actions}>
            <button type="button" className={styles.primaryBtn} onClick={grant} disabled={!valid || busy}>
              {busy ? "Se acordă…" : "Acordă creditele bonus"}
            </button>
          </div>
          {message ? <p className={styles.success} role="status">{message}</p> : null}
          {error ? <p className={styles.error} role="alert">{error}</p> : null}
          {bonusHistory.length ? (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Data</th>
                    <th>Credite</th>
                    <th>Motiv</th>
                  </tr>
                </thead>
                <tbody>
                  {bonusHistory.map((h) => (
                    <tr key={h.id}>
                      <td>{formatDateTime(h.createdAt)}</td>
                      <td>{formatInt(h.credits)}</td>
                      <td>{h.note || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/* ---------------- pachete de credite ---------------- */

function PackRow({ pack, onSaved }) {
  const [form, setForm] = useState(() => packToForm(pack));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const errors = packFormErrors(form);
  const dirty = JSON.stringify(form) !== JSON.stringify(packToForm(pack));

  async function save() {
    setBusy(true);
    setMsg("");
    try {
      await api(`${BASE}/packs/${encodeURIComponent(pack.id)}`, { method: "PUT", body: formToPack(form) });
      setMsg("Salvat");
      onSaved();
    } catch (e) {
      setMsg(e?.data?.message || "Nu s-a putut salva");
    } finally {
      setBusy(false);
    }
  }

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: k === "isActive" ? e.target.checked : e.target.value }));
  return (
    <tr>
      <td><input aria-label="Denumire" value={form.name} onChange={set("name")} /></td>
      <td><input aria-label="Credite" inputMode="numeric" value={form.credits} onChange={set("credits")} size={6} /></td>
      <td><input aria-label="Preț (lei)" inputMode="decimal" value={form.price} onChange={set("price")} size={7} /></td>
      <td><input aria-label="Ordine" inputMode="numeric" value={form.sortOrder} onChange={set("sortOrder")} size={4} /></td>
      <td>
        <label className={styles.toggle}>
          <input type="checkbox" checked={form.isActive} onChange={set("isActive")} /> {form.isActive ? "Activ" : "Inactiv"}
        </label>
      </td>
      <td>
        <button type="button" className={styles.secondaryBtn} onClick={save} disabled={busy || !dirty || errors.length > 0}>
          Salvează
        </button>
        {msg ? <span className={styles.muted}> {msg}</span> : null}
      </td>
    </tr>
  );
}

export function PacksSection() {
  const [data, setData] = useState(null);
  const [form, setForm] = useState({ name: "", credits: "", price: "", sortOrder: "0", isActive: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await api(`${BASE}/packs`));
    } catch {
      setData({ available: false, packs: [] });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const errors = packFormErrors(form);

  async function create() {
    setBusy(true);
    setError("");
    try {
      await api(`${BASE}/packs`, { method: "POST", body: formToPack(form) });
      setForm({ name: "", credits: "", price: "", sortOrder: "0", isActive: false });
      load();
    } catch (e) {
      setError(e?.data?.message || "Pachetul nu a putut fi creat.");
    } finally {
      setBusy(false);
    }
  }

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: k === "isActive" ? e.target.checked : e.target.value }));

  return (
    <section className={styles.card}>
      <h2 className={styles.h2}>Pachete de credite</h2>
      <p className={styles.muted}>
        Furnizorii văd doar pachetele active, cu numărul de credite care devin disponibile după cumpărare (o parte poate acoperi creditele
        folosite peste sold). {data?.purchaseAvailable ? "" : "Cumpărarea nu este disponibilă încă: plata nu e conectată, butonul de plată rămâne dezactivat."}
      </p>
      {data && data.available === false ? (
        <p className={styles.warning}>Pachetele vor fi disponibile după aplicarea migrației 20261212120000_ai_credit_bonus_packs.</p>
      ) : null}
      {data?.packs?.length ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Denumire</th>
                <th>Credite</th>
                <th>Preț (lei)</th>
                <th>Ordine</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.packs.map((p) => (
                <PackRow key={`${p.id}:${p.updatedAt}`} pack={p} onSaved={load} />
              ))}
            </tbody>
          </table>
        </div>
      ) : data?.available !== false ? (
        <p className={styles.muted}>Niciun pachet.</p>
      ) : null}

      <h3 className={styles.h2}>Pachet nou</h3>
      <div className={styles.fields}>
        <label className={styles.field}>
          <span>Denumire</span>
          <input value={form.name} onChange={set("name")} maxLength={80} />
        </label>
        <label className={styles.field}>
          <span>Credite</span>
          <input inputMode="numeric" value={form.credits} onChange={set("credits")} />
        </label>
        <label className={styles.field}>
          <span>Preț (lei)</span>
          <input inputMode="decimal" value={form.price} onChange={set("price")} />
        </label>
        <label className={styles.field}>
          <span>Ordine de afișare</span>
          <input inputMode="numeric" value={form.sortOrder} onChange={set("sortOrder")} />
        </label>
        <label className={styles.toggle}>
          <input type="checkbox" checked={form.isActive} onChange={set("isActive")} /> Activ (vizibil furnizorilor)
        </label>
      </div>
      <div className={styles.actions}>
        <button type="button" className={styles.primaryBtn} onClick={create} disabled={busy || errors.length > 0 || data?.available === false}>
          Adaugă pachetul
        </button>
      </div>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </section>
  );
}

/* ---------------- ansamblu pe furnizori ---------------- */

/**
 * Soldul și activitatea fiecărui furnizor cu portofel (GET /credits/overview): sold, lunare, bonus, cumpărate,
 * consumul lunii / total, bonusuri acordate, pachete cumpărate și valoarea lor, rambursări. Doar citire.
 */
export function CreditsOverviewSection({ onOpenVendor = null }) {
  const [q, setQ] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      api(`${BASE}/overview?limit=100${q.trim().length >= 2 ? `&q=${encodeURIComponent(q.trim())}` : ""}`)
        .then((d) => alive && (setData(d), setError("")))
        .catch((e) => alive && setError(e?.message || "Datele nu au putut fi încărcate."));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q]);
  const items = data?.items || [];
  return (
    <section className={styles.card} id="credite-furnizori">
      <h2 className={styles.h2}>Credite AI pe furnizori</h2>
      <p className={styles.muted}>Sold actual și activitate (consumul lunii = debitările din luna curentă, ora României). Doar citire.</p>
      <input type="search" placeholder="Caută furnizor (nume, email, id)" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Caută furnizor" />
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {data && data.available === false ? <p className={styles.muted}>Portofelul nu e disponibil (migrațiile portofelului neaplicate).</p> : null}
      {items.length ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Furnizor</th>
                <th>Sold</th>
                <th>Lunare (rămase / alocate)</th>
                <th>Suplimentare (cumpărate + bonus)</th>
                <th>Consum lună / total</th>
                <th>Bonusuri acordate</th>
                <th>Pachete cumpărate</th>
                <th>Valoare achiziții</th>
                <th>Credite rambursate</th>
                <th>Ultima activitate</th>
              </tr>
            </thead>
            <tbody>
              {items.map((v) => (
                <tr key={v.vendorId}>
                  <td>
                    {onOpenVendor ? (
                      <button type="button" className={styles.linkBtn} onClick={() => onOpenVendor(v.vendorId)}>{v.name || v.vendorId}</button>
                    ) : (
                      v.name || v.vendorId
                    )}
                    {v.planCode ? <small className={styles.muted}> · {v.planCode}</small> : null}
                  </td>
                  <td><strong>{formatInt(v.available)}</strong></td>
                  <td>{formatInt(v.monthly)} / {formatInt(v.monthlyAllowance)}</td>
                  <td>{formatInt(v.purchased)} + {formatInt(v.bonus)}</td>
                  <td>{formatInt(v.usedMonth)} / {formatInt(v.usedTotal)}</td>
                  <td>{formatInt(v.bonusGranted)}</td>
                  <td>{formatInt(v.purchasesCount)} ({formatInt(v.creditsPurchased)} credite)</td>
                  <td>{lei(v.paidCents)}{v.refundedCents ? <small className={styles.muted}> · rambursat {lei(v.refundedCents)}</small> : null}</td>
                  <td>{formatInt(v.creditsRefunded)}</td>
                  <td>{v.lastActivityAt ? formatDateTime(v.lastActivityAt) : "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : data && data.available !== false ? (
        <p className={styles.muted}>Niciun portofel găsit.</p>
      ) : null}
    </section>
  );
}

/* ---------------- achiziții, documente fiscale, operațiuni nereconciliate ---------------- */

const PURCHASE_STATUS = {
  PENDING: "În așteptarea plății",
  PAID: "Plătită, credite adăugate",
  FAILED: "Eșuată",
  EXPIRED: "Abandonată",
  REFUNDED: "Rambursată",
  PARTIALLY_REFUNDED: "Rambursată parțial",
};
const DOC_STATUS = { PENDING: "În așteptare", ISSUING: "Se emite", ISSUED: "Emisă", FAILED: "Eșuată", NEEDS_REVIEW: "De verificat" };
const REFUND_MODE_LABELS = { commercial: "Comercială (doar partea neconsumată)", mandatory: "Obligatorie (ex. legală)", artfest_error: "Eroare Artfest" };
const REFUND_STATE_LABELS = { pending: "credite blocate, se trimite", sent: "trimisă, așteaptă confirmarea Stripe", unknown: "rezultat necunoscut - reîncearcă", failed: "respinsă, credite restituite", confirmed: "confirmată" };
const INVOICING_MODES = { off: "oprită", record: "doar evidență (fără emitere)", simulate: "simulare locală (document LOCAL)", live: "SmartBill" };
function lei(cents, currency = "RON") {
  return `${(Number(cents || 0) / 100).toLocaleString("ro-RO", { maximumFractionDigits: 2 })} ${currency === "RON" ? "lei" : currency}`;
}

export function PurchasesSection() {
  const [data, setData] = useState(null);
  const [unreconciled, setUnreconciled] = useState(null);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [status, setStatus] = useState("");

  const load = useCallback(async () => {
    try {
      const [p, u] = await Promise.all([api(`${BASE}/purchases?limit=100${status ? `&status=${status}` : ""}`), api(`${BASE}/unreconciled?limit=50`)]);
      setData(p);
      setUnreconciled(u);
      setError("");
    } catch (e) {
      setError(e?.message || "Datele nu au putut fi încărcate.");
    }
  }, [status]);

  useEffect(() => {
    load();
  }, [load]);

  async function retry(doc) {
    setBusyId(doc.id);
    try {
      await api(`${BASE}/invoice-requests/${encodeURIComponent(doc.id)}/retry`, {
        method: "POST",
        body: { confirmedNotIssued: doc.status === "NEEDS_REVIEW" && window.confirm("Confirmi că documentul NU există în SmartBill?") },
      });
      await load();
    } catch (e) {
      setError(e?.message || "Reîncercarea nu a reușit.");
    } finally {
      setBusyId(null);
    }
  }

  const [refundFor, setRefundFor] = useState(null); // { purchase, quote, mode, amount, reason, requestId, busy, error }

  async function openRefund(p) {
    try {
      const q = await api(`${BASE}/purchases/${encodeURIComponent(p.id)}/refund-quote`);
      setRefundFor({ purchase: p, quote: q, mode: "commercial", amount: (q.commercialMaxCents / 100).toFixed(2), reason: "", requestId: newRequestId(), busy: false, error: "" });
    } catch (e) {
      setError(e?.message || "Calculul nu a reușit.");
    }
  }

  async function submitRefund() {
    const f = refundFor;
    const cents = Math.round(Number(String(f.amount).replace(",", ".")) * 100);
    setRefundFor({ ...f, busy: true, error: "" });
    try {
      await api(`${BASE}/purchases/${encodeURIComponent(f.purchase.id)}/refund`, { method: "POST", body: { mode: f.mode, amountCents: cents, reason: f.reason, requestId: f.requestId } });
      setRefundFor(null);
      await load();
    } catch (e) {
      // aceeași cerere (requestId) poate fi retrimisă: nu se rambursează de două ori
      setRefundFor({ ...f, busy: false, error: e?.data?.message || e?.message || "Rambursarea nu a reușit." });
    }
  }

  const items = data?.items || [];
  const blockers = data?.purchaseBlockers || [];
  return (
    <section className={styles.card} id="achizitii-credite">
      <h2 className={styles.h2}>Achiziții de credite AI</h2>
      <p className={styles.muted}>
        Cumpărare: <strong>{data?.purchaseAvailable ? "pornită" : "oprită"}</strong> · Facturare credite:{" "}
        <strong>{INVOICING_MODES[data?.invoicingMode] || data?.invoicingMode || "oprită"}</strong>. Creditele se adaugă doar după
        confirmarea plății Stripe (webhook), o singură dată. Facturile emise apar și în Facturare → „Credite AI”.
      </p>
      {blockers.length ? (
        <ul className={styles.plainList} aria-label="De ce e oprită cumpărarea">
          {blockers.map((b) => (
            <li key={b}>{PURCHASE_BLOCKER_LABELS[b] || b}</li>
          ))}
        </ul>
      ) : null}
      <label className={styles.muted}>
        Stare plată{" "}
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Toate</option>
          {Object.entries(PURCHASE_STATUS).map(([k, v]) => (
            <option key={k} value={k}>{v}</option>
          ))}
        </select>
      </label>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {data && data.available === false ? <p className={styles.muted}>Tabelul achizițiilor nu există încă (migrația 20261222120000 neaplicată).</p> : null}
      {items.length ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Data tranzacției</th>
                <th>Furnizor</th>
                <th>Pachet</th>
                <th>Valoare</th>
                <th>Stare plată</th>
                <th>Credite rambursate</th>
                <th>Stripe</th>
                <th>Factură / storno</th>
                <th>Istoric</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((p) => (
                <tr key={p.id}>
                  <td>
                    {formatDateTime(p.paidAt || p.createdAt)}
                    {p.paidAt ? null : <small className={styles.muted}> (inițiată)</small>}
                  </td>
                  <td>{p.vendorName || p.vendorId}</td>
                  <td>{p.packName} ({formatInt(p.credits)} credite)</td>
                  <td>{lei(p.priceCents, p.currency)}{p.refundedCents ? <small className={styles.muted}> · rambursat {lei(p.refundedCents, p.currency)}</small> : null}</td>
                  <td>
                    {PURCHASE_STATUS[p.status] || p.status}
                    {p.livemode === false ? <small className={styles.muted}> · TEST</small> : null}
                    {p.lastError ? <small className={styles.error}> {p.lastError}</small> : null}
                  </td>
                  <td>{formatInt(p.refundedCredits)}</td>
                  <td>
                    <small><code>{p.stripePaymentIntentId || p.stripeCheckoutSessionId || "-"}</code></small>
                  </td>
                  <td>
                    {(p.documents || []).length === 0 ? <small className={styles.muted}>fără cerere (facturare oprită)</small> : null}
                    {(p.documents || []).map((d) => (
                      <div key={d.id}>
                        {d.kind === "REFUND" ? "Storno" : "Factură"}: {DOC_STATUS[d.status] || d.status}
                        {d.invoice ? (
                          <small className={styles.muted}> · {d.invoice.label || d.invoice.id} · {d.invoice.totalGross.toLocaleString("ro-RO")} {d.invoice.currency}{d.invoice.hasDocument ? " · PDF" : ""}</small>
                        ) : null}
                        {d.lastError ? <small className={styles.error}> {d.lastError}</small> : null}
                        {d.status === "FAILED" || d.status === "NEEDS_REVIEW" ? (
                          <button type="button" className={styles.linkBtn} disabled={busyId === d.id} onClick={() => retry(d)}>
                            Reîncearcă
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </td>
                  <td>
                    {Array.isArray(p.history) && p.history.length ? (
                      <details>
                        <summary>{p.history.length} modificări</summary>
                        <ul className={styles.plainList}>
                          {p.history.map((h, i) => (
                            <li key={i}><small>{formatDateTime(h.at)} · {h.text}</small></li>
                          ))}
                        </ul>
                      </details>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td>
                    {(p.refundIncidents || []).map((i) => (
                      <div key={i.refundId} className={styles.error}>
                        <small>Incident: rambursare externă {lei(i.cents, p.currency)}, peste partea neconsumată cu {lei(i.excessCents, p.currency)} ({formatInt(i.consumedCredits)} credite deja folosite)</small>
                      </div>
                    ))}
                    {(p.refundRequests || []).filter((r) => r.state !== "confirmed").map((r) => (
                      <div key={r.requestId}><small className={styles.muted}>Rambursare {REFUND_MODE_LABELS[r.mode] || r.mode}: {lei(r.cents, p.currency)} · {REFUND_STATE_LABELS[r.state] || r.state}</small></div>
                    ))}
                    {p.status === "PAID" || p.status === "PARTIALLY_REFUNDED" ? (
                      <button type="button" className={styles.linkBtn} onClick={() => openRefund(p)}>
                        Rambursează…
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : data && data.available !== false ? (
        <p className={styles.muted}>Nicio achiziție{status ? " cu această stare" : " încă"}.</p>
      ) : null}

      {refundFor ? (
        <div className={styles.card} role="dialog" aria-label="Rambursare pachet">
          <h3 className={styles.h2}>Rambursare: {refundFor.purchase.packName} · {refundFor.purchase.vendorName || refundFor.purchase.vendorId}</h3>
          <p className={styles.muted}>
            Neconsumate: {formatInt(refundFor.quote.unconsumedCredits)} credite · maxim comercial {lei(refundFor.quote.commercialMaxCents, refundFor.purchase.currency)} · maxim obligatorie / eroare Artfest {lei(refundFor.quote.exceptionalMaxCents, refundFor.purchase.currency)}.
            Creditele aferente se blochează înainte de rambursarea Stripe.
          </p>
          {refundFor.quote.busy ? <p className={styles.error}>O rambursare pentru acest pachet este deja în curs.</p> : null}
          <label>
            Tip{" "}
            <select
              value={refundFor.mode}
              onChange={(e) => {
                const mode = e.target.value;
                const max = mode === "commercial" ? refundFor.quote.commercialMaxCents : refundFor.quote.exceptionalMaxCents;
                setRefundFor({ ...refundFor, mode, amount: (max / 100).toFixed(2) });
              }}
            >
              {Object.entries(REFUND_MODE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
          </label>{" "}
          <label>Sumă (lei) <input inputMode="decimal" value={refundFor.amount} onChange={(e) => setRefundFor({ ...refundFor, amount: e.target.value.replace(/[^\d.,]/g, "") })} size={8} /></label>{" "}
          <label>Motiv <input value={refundFor.reason} onChange={(e) => setRefundFor({ ...refundFor, reason: e.target.value })} size={40} placeholder="obligatoriu, minimum 5 caractere" /></label>
          {refundFor.error ? <p className={styles.error} role="alert">{refundFor.error}</p> : null}
          <p>
            <button type="button" className={styles.linkBtn} disabled={refundFor.busy || refundFor.reason.trim().length < 5} onClick={submitRefund}>
              {refundFor.busy ? "Se rambursează…" : "Confirmă rambursarea"}
            </button>{" "}
            <button type="button" className={styles.linkBtn} disabled={refundFor.busy} onClick={() => setRefundFor(null)}>Renunță</button>
          </p>
        </div>
      ) : null}

      <h3 className={styles.h2}>Operațiuni AI nereconciliate</h3>
      <p className={styles.muted}>Rezervări expirate fără debitare (operațiune întreruptă sau debitare eșuată). Nu se debitează retroactiv.</p>
      {(unreconciled?.items || []).length ? (
        <ul className={styles.plainList}>
          {unreconciled.items.map((r) => (
            <li key={r.id}>
              {formatDateTime(r.createdAt)} · {r.feature} · {formatInt(r.credits)} credite · furnizor {r.vendorId}
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.muted}>Nicio operațiune nereconciliată.</p>
      )}
    </section>
  );
}

/* ---------------- evidența financiară a creditelor AI ---------------- */

const usdText = (v) => (v == null ? "-" : `${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })} USD`);
const firstOfMonth = () => `${new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date()).slice(0, 7)}-01`;
const todayRo = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());

/**
 * Încasări din pachete, rambursări, comisioane Stripe, costuri AI estimate (taxabile / gratuite / creditele incluse),
 * diferența (doar cu un curs USD/RON introdus) și achizițiile cu facturile lor. Filtre: perioadă, furnizor, stare.
 * Estimările sunt marcate ca atare - nu sunt costuri certe și nici profit contabil.
 */
export function CreditsFinanceSection({ vendorId = "", onVendorChange = () => {} }) {
  const [from, setFrom] = useState(firstOfMonth);
  const [to, setTo] = useState(todayRo);
  const [status, setStatus] = useState("");
  const [usdRon, setUsdRon] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    const qs = new URLSearchParams({ from, to });
    if (vendorId) qs.set("vendorId", vendorId);
    if (status) qs.set("status", status);
    if (Number(usdRon.replace(",", ".")) > 0) qs.set("usdRon", usdRon.replace(",", "."));
    try {
      setData(await api(`${BASE}/finance?${qs}`));
      setError("");
    } catch (e) {
      setError(e?.message || "Evidența nu a putut fi încărcată.");
    }
  }, [from, to, vendorId, status, usdRon]);

  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);

  async function readFee(p) {
    setBusyId(p.id);
    try {
      const r = await api(`${BASE}/purchases/${encodeURIComponent(p.id)}/stripe-fee`, { method: "POST" });
      if (!r?.ok) setError("Stripe nu a decontat încă tranzacția; încearcă mai târziu.");
      await load();
    } catch (e) {
      setError(e?.message || "Comisionul nu a putut fi citit.");
    } finally {
      setBusyId(null);
    }
  }

  const r = data?.receipts;
  const c = data?.aiCosts;
  const cr = data?.credits;
  return (
    <section className={styles.card} id="evidenta-credite">
      <h2 className={styles.h2}>Evidența financiară a creditelor AI</h2>
      <p className={styles.muted}>Estimările sunt marcate ca atare: nu sunt costuri certe și nici profit contabil.</p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "end" }}>
        <label>De la <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>Până la <input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <label>
          Stare plată{" "}
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Toate</option>
            {Object.entries(PURCHASE_STATUS).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
        </label>
        <label>Furnizor (id) <input value={vendorId} onChange={(e) => onVendorChange(e.target.value.trim())} placeholder="toți" size={14} /></label>
        <label title="Cursul îl introduci tu (ex. BNR din ziua respectivă); fără el nu se calculează diferența.">
          Curs USD/RON <input inputMode="decimal" value={usdRon} onChange={(e) => setUsdRon(e.target.value.replace(/[^\d.,]/g, ""))} placeholder="ex. BNR" size={7} />
        </label>
      </div>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {data ? (
        <>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <tbody>
                <tr><th scope="row">Venituri din pachete (încasate, brut)</th><td>{lei(r.grossCents)} · {formatInt(r.purchasesPaid)} achiziții · {formatInt(r.creditsSold)} credite</td></tr>
                <tr><th scope="row">Rambursări</th><td>{lei(r.refundedCents)} · {formatInt(r.creditsRefunded)} credite scoase</td></tr>
                {r.refundsByType ? (
                  <tr><th scope="row">… pe tipuri</th><td>{r.refundsByType.filter((x) => x.count).map((x) => `${REFUND_MODE_LABELS[x.type] || "externă din Stripe"}: ${lei(x.cents)} (${x.count})`).join(" · ") || "-"}</td></tr>
                ) : null}
                {r.refundIncidents?.count ? (
                  <tr><th scope="row">Incidente rambursare</th><td className={styles.error}>{r.refundIncidents.count} · {lei(r.refundIncidents.excessCents)} rambursați peste contravaloarea creditelor neconsumate</td></tr>
                ) : null}
                <tr><th scope="row">Comisioane Stripe (reale, citite din tranzacții)</th><td>{lei(r.stripeFeesCents)}{r.stripeFeesMissing ? <small className={styles.muted}> · {r.stripeFeesMissing} plăți fără comision citit</small> : null}</td></tr>
                <tr><th scope="row">Încasări nete (brut - rambursări - comisioane)</th><td><strong>{lei(r.netCents)}</strong> <small className={styles.muted}>pot include TVA</small></td></tr>
                <tr><th scope="row">Cost AI total (estimat)</th><td>{usdText(c.totalUsd)}</td></tr>
                <tr><th scope="row">… acțiuni taxabile (estimat)</th><td>{usdText(c.paidFeaturesUsd)} · {formatInt(cr.debited)} credite consumate{c.perCreditUsd != null ? ` · ~${usdText(c.perCreditUsd)} / credit` : ""}</td></tr>
                <tr><th scope="row">… creditele incluse în abonamente (estimat)</th><td>{usdText(c.includedCreditsUsd)} · {formatInt(cr.fromMonthly)} credite lunare</td></tr>
                <tr><th scope="row">… creditele bonus / cumpărate (estimat)</th><td>{usdText(c.bonusCreditsUsd)} ({formatInt(cr.fromBonus)}) · {usdText(c.purchasedCreditsUsd)} ({formatInt(cr.fromPurchased)})</td></tr>
                <tr><th scope="row">Funcționalități AI gratuite (estimat)</th><td>{usdText(c.freeFeaturesUsd)}</td></tr>
                <tr>
                  <th scope="row">Diferența încasări nete - costuri (estimată)</th>
                  <td>
                    {data.difference ? (
                      <>
                        față de costul creditelor cumpărate: {data.difference.vsPurchasedCreditsCostCents == null ? "-" : lei(data.difference.vsPurchasedCreditsCostCents)} · față de tot costul AI: {lei(data.difference.vsTotalAiCostCents)}
                        <small className={styles.muted}> (curs {data.difference.usdRon})</small>
                      </>
                    ) : (
                      <small className={styles.muted}>Introdu cursul USD/RON pentru calcul.</small>
                    )}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <ul className={styles.plainList}>
            {(data.notes || []).map((n) => (
              <li key={n}><small className={styles.muted}>{n}</small></li>
            ))}
            {data.available && data.available.usage === false ? <li><small className={styles.muted}>Statistica consumului AI nu e disponibilă.</small></li> : null}
          </ul>
          {c.byFeature.length ? (
            <details>
              <summary>Costul estimat pe operațiune ({c.byFeature.length})</summary>
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr><th>Operațiune</th><th>Tip</th><th>Model</th><th>Cereri</th><th>Tokeni (in / out)</th><th>Cost estimat</th></tr>
                  </thead>
                  <tbody>
                    {c.byFeature.map((f) => (
                      <tr key={`${f.feature}:${f.model}`}>
                        <td>{f.feature}</td>
                        <td>{f.category === "vendor_action" ? "taxabilă" : "gratuită"}</td>
                        <td>{f.model || "-"}</td>
                        <td>{formatInt(f.requests)}</td>
                        <td>{formatInt(f.inputTokens)} / {formatInt(f.outputTokens)}</td>
                        <td>{usdText(f.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          ) : (
            <p className={styles.muted}>Niciun consum AI înregistrat în perioadă.</p>
          )}
          <h3 className={styles.h2}>Achizițiile din perioadă</h3>
          {data.purchases.length ? (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr><th>Data</th><th>Furnizor</th><th>Pachet</th><th>Valoare</th><th>Comision Stripe</th><th>Stare</th><th>Plată Stripe</th><th>Factură</th></tr>
                </thead>
                <tbody>
                  {data.purchases.map((p) => (
                    <tr key={p.id}>
                      <td>{formatDateTime(p.paidAt || p.createdAt)}</td>
                      <td>{p.vendorName || p.vendorId}</td>
                      <td>{p.packName} ({formatInt(p.credits)})</td>
                      <td>{lei(p.priceCents, p.currency)}{p.refundedCents ? <small className={styles.muted}> · rambursat {lei(p.refundedCents, p.currency)}</small> : null}</td>
                      <td>
                        {p.stripeFee ? lei(p.stripeFee.feeCents, p.stripeFee.currency) : p.stripePaymentIntentId ? (
                          <button type="button" className={styles.linkBtn} disabled={busyId === p.id} onClick={() => readFee(p)}>Citește din Stripe</button>
                        ) : "-"}
                      </td>
                      <td>{PURCHASE_STATUS[p.status] || p.status}{p.livemode === false ? <small className={styles.muted}> · TEST</small> : null}</td>
                      <td><small><code>{p.stripePaymentIntentId || p.stripeCheckoutSessionId || "-"}</code></small></td>
                      <td>
                        {(p.documents || []).map((d) => (
                          <div key={d.id}>
                            <small>{d.kind === "REFUND" ? "Storno" : "Factură"}: {d.invoice ? d.invoice.label : DOC_STATUS[d.status] || d.status}</small>
                            {d.lastError ? <small className={styles.error}> {d.lastError}</small> : null}
                          </div>
                        ))}
                        {!(p.documents || []).length ? <small className={styles.muted}>-</small> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={styles.muted}>Nicio achiziție în perioadă.</p>
          )}
        </>
      ) : null}
    </section>
  );
}
