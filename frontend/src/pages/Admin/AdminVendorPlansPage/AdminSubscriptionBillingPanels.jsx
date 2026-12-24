// src/pages/Admin/AdminVendorPlansPage/AdminSubscriptionBillingPanels.jsx
import { useCallback, useEffect, useState } from "react";
import { api } from "../../../lib/api";
import styles from "./AdminSubscriptionBillingPanels.module.css";
import {
  CLAIM_LABELS,
  REQUEST_LABELS,
  endOfDayIso,
  invoicingModeText,
  kindLabel,
  lei,
  requestActions,
  toDateInput,
} from "./adminSubscriptionBilling.js";

const PAGE = 50;
const day = (value) => (value ? new Date(value).toLocaleDateString("ro-RO", { dateStyle: "medium" }) : "—");

/** Beneficiar confirmat: perioada ofertei, prețul lunar de acum și cel de după ofertă. */
function claimOfferText(c) {
  const sub = c.subscription;
  const current = sub?.live ? (sub.currentPriceCents != null ? `${lei(sub.currentPriceCents)}/${sub.period === "year" ? "an" : "lună"}` : "—") : "abonament încheiat";
  const after = sub?.priceAfterOfferCents != null ? `${lei(sub.priceAfterOfferCents)}/${sub?.period === "year" ? "an" : "lună"}` : "—";
  const end = `${c.offerEndsAtEstimated ? "≈ " : ""}${day(c.offerEndsAt)}`;
  return `Ofertă: ${day(c.offerStartsAt)} – ${end} · preț actual: ${current} · după ofertă: ${after}`;
}
const date = (value) => (value ? new Date(value).toLocaleString("ro-RO", { dateStyle: "medium", timeStyle: "short" }) : "");

export default function AdminSubscriptionBillingPanels() {
  return (
    <>
      <OfferPanel />
      <InvoicesPanel />
    </>
  );
}

function OfferPanel() {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const show = useCallback((d) => {
    setData(d);
    if (d.settings) setForm({ ...d.settings, endsAt: toDateInput(d.settings.endsAt) });
  }, []);

  useEffect(() => {
    api("/api/admin/subscription-offer").then(show).catch((e) => setMessage(e?.message || "Nu am putut încărca oferta."));
  }, [show]);

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const body = { enabled: form.enabled, maxClaims: Number(form.maxClaims), endsAt: endOfDayIso(form.endsAt) };
      show(await api("/api/admin/subscription-offer", { method: "PUT", body }));
      setMessage("Oferta a fost salvată.");
    } catch (e) {
      setMessage(e?.message || "Oferta nu a putut fi salvată.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="offer-title">
      <h3 id="offer-title">Oferta de lansare Pro</h3>
      {data && (
        <p className={styles.muted}>
          {lei(data.terms.priceCents)}/lună în primele {data.terms.months} luni, doar Pro cu plată lunară, cel mult {data.terms.maxVendors} vânzători.
          Oprirea ofertei nu îi afectează pe cei care o au deja.
        </p>
      )}
      {data && !data.ready && <p>Oferta se poate porni după aplicarea migrației pentru ofertă și facturare.</p>}

      {form && (
        <>
          <p>
            <strong>{data.settings.maxClaims}</strong> locuri în total: <strong>{data.counts.used}</strong> confirmate,{" "}
            <strong>{data.counts.reserved}</strong> rezervate temporar (plată în curs), <strong>{data.counts.free}</strong> disponibile
          </p>
          {Number(form.maxClaims) < data.counts.used + data.counts.reserved && (
            <p className={styles.muted} role="note">
              Numărul ales e mai mic decât locurile deja ocupate. Beneficiarii confirmați își păstrează oferta; doar furnizorii noi
              nu o mai primesc.
            </p>
          )}
          <form className={styles.row} onSubmit={save}>
            <label className={styles.check}>
              <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
              Ofertă pornită
            </label>
            <label>
              Număr de locuri
              <input
                type="number"
                min="0"
                max={data.terms.maxVendors}
                required
                value={form.maxClaims}
                onChange={(e) => setForm({ ...form, maxClaims: e.target.value })}
              />
            </label>
            <label>
              Ultima zi (opțional)
              <input type="date" value={form.endsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })} />
            </label>
            <button type="submit" className={styles.btn} disabled={busy}>
              Salvează
            </button>
          </form>
        </>
      )}
      {message && <p role="status">{message}</p>}

      {data?.claims?.length > 0 && (
        <details>
          <summary>Vânzători ({data.claims.length})</summary>
          <ul className={styles.list}>
            {data.claims.map((c) => (
              <li key={c.vendorId}>
                <span>
                  <strong>{c.vendorName}</strong>: {CLAIM_LABELS[c.status]}, {date(c.usedAt || c.releasedAt || c.reservedAt)}
                  {c.status === "USED" && (
                    <>
                      <br />
                      {claimOfferText(c)}
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function InvoicesPanel() {
  const [data, setData] = useState(null);
  const [status, setStatus] = useState("");
  const [skip, setSkip] = useState(0);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      setData(await api(`/api/admin/subscription-invoices?${new URLSearchParams({ status, skip, take: PAGE })}`));
    } catch (e) {
      setError(e?.message || "Nu am putut încărca facturile.");
    }
  }, [status, skip]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <section className={styles.panel} aria-labelledby="sub-invoices-title">
      <h3 id="sub-invoices-title">Facturi fiscale pentru abonamente</h3>
      {data && <p className={styles.muted}>{invoicingModeText(data)}</p>}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}

      {data && data.mode !== "off" && (
        <>
          <div className={styles.row}>
            <label>
              Stare
              <select
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  setSkip(0);
                }}
              >
                <option value="">Toate</option>
                {Object.entries(REQUEST_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label} ({data.counts[value] || 0})
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className={styles.btn} onClick={load}>
              Reîncarcă
            </button>
          </div>

          {data.items.length ? (
            <ul className={styles.list}>
              {data.items.map((item) => (
                <InvoiceRequest key={item.id} item={item} mode={data.mode} onDone={load} />
              ))}
            </ul>
          ) : (
            <p className={styles.muted}>Nu există cereri de factură.</p>
          )}

          {data.total > PAGE && (
            <div className={styles.row}>
              <button type="button" className={styles.btn} disabled={!skip} onClick={() => setSkip(skip - PAGE)}>
                Înapoi
              </button>
              <button type="button" className={styles.btn} disabled={skip + PAGE >= data.total} onClick={() => setSkip(skip + PAGE)}>
                Înainte
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function InvoiceRequest({ item, mode, onDone }) {
  const [confirmed, setConfirmed] = useState(false);
  const [link, setLink] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const actions = requestActions(item, mode);

  async function send(action, body) {
    setBusy(true);
    setError("");
    try {
      await api(`/api/admin/subscription-invoices/${item.id}/${action}`, { method: "POST", body });
      await onDone();
    } catch (e) {
      setError(e?.message || "Operațiunea nu a reușit.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li>
      <span>
        <strong>{item.vendorName}</strong>: {item.planName}, {kindLabel(item.kind)}, {lei(item.amountCents)}, plătit {date(item.paidAt)}
        {item.livemode ? "" : " (plată TEST)"}
      </span>
      <span>
        {REQUEST_LABELS[item.status]}
        {item.invoiceLabel && `: ${item.invoiceLabel}`}
      </span>
      <span className={styles.muted}>Stripe: {item.stripeInvoiceId}</span>
      {item.lastError && <span className={styles.error}>{item.lastError}</span>}

      {actions.confirm && (
        <label>
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> Am verificat în SmartBill: factura pentru
          această plată NU există
        </label>
      )}
      {(actions.retry || actions.link) && (
        <div className={styles.row}>
          {actions.retry && (
            <button
              type="button"
              className={styles.btn}
              disabled={busy || (actions.confirm && !confirmed)}
              onClick={() => send("retry", { confirmedNotIssued: confirmed })}
            >
              Reîncearcă emiterea
            </button>
          )}
          {actions.link && !link && (
            <button type="button" className={styles.btn} disabled={busy} onClick={() => setLink({ series: "", number: "", issueDate: "" })}>
              Factura există deja
            </button>
          )}
        </div>
      )}
      {link && actions.link && (
        <form
          className={styles.row}
          onSubmit={(e) => {
            e.preventDefault();
            send("link", link);
          }}
        >
          {[
            ["series", "Serie", "text"],
            ["number", "Număr", "text"],
            ["issueDate", "Data facturii", "date"],
          ].map(([key, label, type]) => (
            <label key={key}>
              {label}
              <input type={type} required value={link[key]} onChange={(e) => setLink({ ...link, [key]: e.target.value })} />
            </label>
          ))}
          <button type="submit" className={styles.btn} disabled={busy}>
            Leagă factura
          </button>
        </form>
      )}
      {error && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
    </li>
  );
}
