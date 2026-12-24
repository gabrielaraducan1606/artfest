// src/features/storefront/OrderPage.jsx
//
// Confirmarea comenzii, pe domeniul magazinului (/comanda/:id). Accesul: tokenul primit la plasare, adus în
// fragmentul URL (#t=..., nu ajunge la server / în loguri), mutat în sessionStorage și trimis doar în header.
// Serverul arată comanda DOAR dacă tokenul e corect și comanda e a acestui magazin (altfel „negăsită”).
// Plata cu cardul: starea vine doar de la server (confirmată de webhook-ul Stripe). După întoarcerea din Stripe
// (?plata=confirmare) pagina reîntreabă serverul o vreme; până atunci comanda NU apare ca plătită.

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { storefrontStyles as styles } from "../storeBuilder/Storefront.jsx";
import { formatCents } from "./storefrontCart.js";
import { orderPaymentNotice, paymentReturnParam, readOrderToken } from "./checkoutLogic.js";
import { RO_COUNTIES } from "../../../../backend/src/constants/roCounties.js";

const countyName = (code) => RO_COUNTIES.find((c) => c.code === code)?.name || code;
const PAYMENT_LABELS = { COD: "Ramburs, la livrare", CARD: "Online, cu cardul" };
const POLL_MS = 3000;
const POLL_TRIES = 20; // ~1 minut

export default function OrderPage({ source, paths }) {
  const { id } = useParams();
  const [state, setState] = useState({ status: "loading", order: null });
  const [token, setToken] = useState(null);
  const [returnParam] = useState(() => paymentReturnParam(window.location.search));
  const [waitedOut, setWaitedOut] = useState(false);
  const [paying, setPaying] = useState({ busy: false, error: null });
  const [invoiceState, setInvoiceState] = useState({ busy: false, error: null });
  const downloadInvoice = async (inv) => {
    if (!token || !source.invoicePdf) return;
    setInvoiceState({ busy: true, error: null });
    try {
      const blob = await source.invoicePdf(id, inv.id, token);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `Factura-${(inv.label || "comanda").replace(/[^A-Za-z0-9_-]+/g, "-")}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setInvoiceState({ busy: false, error: null });
    } catch {
      setInvoiceState({ busy: false, error: "Factura nu a putut fi descărcată. Încearcă din nou." });
    }
  };
  const tries = useRef(0);

  const load = useCallback(
    (t) =>
      source
        .order(id, t)
        .then((res) => setState({ status: "ready", order: res.order }))
        .catch(() => setState((s) => (s.status === "ready" ? s : { status: "missing", order: null }))),
    [id, source]
  );

  useEffect(() => {
    let storage = null;
    try {
      storage = window.sessionStorage;
    } catch {
      storage = null;
    }
    const { token, fromHash } = readOrderToken(id, window.location.hash, storage);
    if (fromHash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
    if (!token || !source.order) {
      setState({ status: "missing", order: null });
      return;
    }
    setToken(token);
    load(token);
  }, [id, source, load]);

  const notice = orderPaymentNotice(state.order?.payment, returnParam, { waitedOut });
  // după întoarcerea din Stripe: reîntreabă serverul până confirmă webhook-ul (sau expiră așteptarea)
  useEffect(() => {
    if (!notice.poll || !token) return undefined;
    const timer = setTimeout(() => {
      tries.current += 1;
      if (tries.current >= POLL_TRIES) setWaitedOut(true);
      else load(token);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [notice.poll, token, state.order, load]);

  async function pay() {
    if (!source.pay || !token) return;
    setPaying({ busy: true, error: null });
    try {
      const res = await source.pay(id, token);
      if (res?.redirectUrl) window.location.assign(res.redirectUrl);
      else setPaying({ busy: false, error: "Plata nu a putut fi pornită. Încearcă din nou." });
    } catch (error) {
      setPaying({ busy: false, error: error?.data?.message || "Plata nu a putut fi pornită. Încearcă din nou." });
      load(token);
    }
  }

  if (state.status === "loading") {
    return (
      <div className={styles.page}>
        <p className={styles.state} role="status">
          Se încarcă comanda…
        </p>
      </div>
    );
  }
  if (state.status === "missing") {
    return (
      <div className={styles.page} data-testid="sf-order-missing">
        <h1 className={styles.pageTitle}>Comanda nu a fost găsită</h1>
        <p>Linkul nu mai este valabil pe acest dispozitiv. Pentru detalii, contactează magazinul și menționează numărul comenzii.</p>
        <a href={paths.home}>Înapoi la magazin</a>
      </div>
    );
  }

  const o = state.order;
  const cancelled = o.status === "CANCELLED";
  const title = notice.title || (cancelled ? "Comanda a fost anulată." : "Mulțumim! Comanda a fost înregistrată.");
  return (
    <div className={styles.page} data-testid="sf-order">
      <h1 className={styles.pageTitle}>{title}</h1>
      {notice.message ? (
        <p className={styles.notice} role={notice.poll ? "status" : undefined} data-testid="sf-order-payment" data-state={o.payment?.state}>
          {notice.message}
        </p>
      ) : null}
      {notice.deadline ? (
        <p className={styles.notice} data-testid="sf-order-deadline">
          {notice.deadline}
        </p>
      ) : null}
      {notice.showPay ? (
        <p>
          <button type="button" className={styles.cartButton} onClick={pay} disabled={paying.busy} data-testid="sf-order-pay">
            {paying.busy ? "Se deschide plata…" : "Plătește cu cardul"}
          </button>
        </p>
      ) : null}
      {paying.error ? <p className={styles.notice} role="alert">{paying.error}</p> : null}
      <p>
        Numărul comenzii: <strong data-testid="sf-order-number">{o.orderNumber}</strong>
      </p>
      <p className={styles.fieldHint}>Păstrează numărul comenzii pentru orice întrebare adresată magazinului.</p>
      {o.invoices?.length && source.invoicePdf ? (
        <p data-testid="sf-order-invoices">
          {o.invoices.map((inv) => (
            <button key={inv.id} type="button" className={styles.cartContinue} onClick={() => downloadInvoice(inv)} disabled={invoiceState.busy}>
              Descarcă factura {inv.label}
            </button>
          ))}
          {invoiceState.error ? <span role="alert"> {invoiceState.error}</span> : null}
        </p>
      ) : null}
      <div className={styles.cartLayout}>
        <ul className={styles.cartLines}>
          {o.items.map((it, i) => (
            <li key={i} className={styles.cartLineDetails}>
              <strong>{it.title}</strong>
              <span>
                {it.qty} buc. · {formatCents(it.unitPriceCents * it.qty)}
              </span>
            </li>
          ))}
        </ul>
        <aside className={styles.cartSummary} aria-label="Sumarul comenzii">
          <dl>
            <div>
              <dt>Produse</dt>
              <dd>{formatCents(o.productsCents)}</dd>
            </div>
            <div>
              <dt>Transport</dt>
              <dd>{o.shippingCents === 0 ? "Gratuit" : formatCents(o.shippingCents)}</dd>
            </div>
            <div className={styles.cartTotal}>
              <dt>Total</dt>
              <dd>{formatCents(o.totalCents)}</dd>
            </div>
          </dl>
          <p className={styles.cartNote}>
            Plata: {PAYMENT_LABELS[o.paymentMethod] || o.paymentMethod}
            {o.payment?.state === "paid" ? " · confirmată" : o.payment?.state === "awaiting" ? " · neconfirmată" : ""}
          </p>
          <p className={styles.cartNote}>
            Livrare: {[o.delivery.street, o.delivery.city, countyName(o.delivery.county)].filter(Boolean).join(", ")}
          </p>
          <a href={paths.products()} className={styles.cartContinue}>
            Continuă cumpărăturile
          </a>
        </aside>
      </div>
    </div>
  );
}
