// src/features/storefront/CheckoutPage.jsx
//
// Finalizarea comenzii pe domeniul propriu, fără cont, în identitatea vizuală a magazinului (aceleași stiluri
// ca restul site-ului). Tot ce ține de bani vine de pe server (source.checkoutQuote): coșul revalidat,
// transportul (setările magazinului), plățile eligibile, documentele de acceptat. Plasarea (source.placeOrder)
// trimite totalul văzut: dacă serverul calculează altceva, comanda NU se plasează și clientul reconfirmă.
// În previzualizare: doar sumarul, fără plasare.

import { useEffect, useMemo, useRef, useState } from "react";
import { storefrontStyles as styles } from "../storeBuilder/Storefront.jsx";
import { RO_COUNTIES } from "../../../../backend/src/constants/roCounties.js";
import { formatCents, linesForServer, reconcileWithServer, serverLineFor } from "./storefrontCart.js";
import {
  EMPTY_CHECKOUT_FORM,
  addressFromForm,
  checkoutKeyFor,
  clearCheckoutKey,
  missingFields,
  photoQuantityNote,
  placeOrderBody,
  saveOrderToken,
} from "./checkoutLogic.js";

const QUOTE_DELAY_MS = 450;
// adresa păstrează CODUL județului, ca la checkout-ul marketplace (AWB, dashboard)
const COUNTIES = [...RO_COUNTIES].sort((a, b) => a.name.localeCompare(b.name, "ro"));
const sessionStore = () => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

function TextField({ id, label, value, onChange, type = "text", autoComplete, required = true, invalid, inputMode }) {
  return (
    <label className={styles.field} htmlFor={id}>
      <span className={styles.fieldLabel}>
        {label}
        {required ? " *" : ""}
      </span>
      <input
        id={id}
        className={styles.input}
        type={type}
        value={value}
        inputMode={inputMode}
        autoComplete={autoComplete}
        aria-invalid={invalid ? "true" : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function CountyField({ id, label, value, onChange, invalid }) {
  return (
    <label className={styles.field} htmlFor={id}>
      <span className={styles.fieldLabel}>{label} *</span>
      <select id={id} className={styles.input} value={value} aria-invalid={invalid ? "true" : undefined} onChange={(e) => onChange(e.target.value)}>
        <option value="">Alege județul</option>
        {COUNTIES.map((c) => (
          <option key={c.code} value={c.code}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function CheckoutPage({ source, cart, paths, preview }) {
  const [form, setForm] = useState(EMPTY_CHECKOUT_FORM);
  const [selection, setSelection] = useState({ fulfillment: "VENDOR_COURIER", method: "HOME" });
  const [paymentMethod, setPaymentMethod] = useState("COD");
  const [accepted, setAccepted] = useState({});
  const [quote, setQuote] = useState({ status: "loading", data: null, error: null });
  const [notices, setNotices] = useState([]);
  const [placing, setPlacing] = useState({ busy: false, error: null });
  const [touched, setTouched] = useState(false);
  const requestRef = useRef(0);

  const linesKey = JSON.stringify(linesForServer(cart.lines));
  const addressKey = JSON.stringify(addressFromForm(form));
  const scope = source.host || `preview:${source.serviceId || ""}`;

  // sumarul de pe server: la deschidere și după fiecare modificare a coșului / adresei / livrării
  useEffect(() => {
    if (!cart.lines.length) {
      setQuote({ status: "empty", data: null, error: null });
      return undefined;
    }
    const id = ++requestRef.current;
    setQuote((q) => ({ ...q, status: q.data ? "refreshing" : "loading" }));
    const timer = setTimeout(() => {
      source
        .checkoutQuote({ lines: JSON.parse(linesKey), address: JSON.parse(addressKey), selection })
        .then((data) => {
          if (id !== requestRef.current) return;
          setQuote({ status: "ready", data, error: null });
          const cartLines = data.cart?.lines || [];
          const changed = cartLines.filter((l) => l.status === "adjusted").flatMap((l) => l.messages.map((m) => `${l.product?.title || "Produs"}: ${m}`));
          if (changed.length) setNotices(changed);
          const next = reconcileWithServer(cart.lines, cartLines);
          if (JSON.stringify(linesForServer(next)) !== linesKey) cart.replace(next);
        })
        .catch((error) => id === requestRef.current && setQuote({ status: "error", data: null, error }));
    }, QUOTE_DELAY_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linesKey, addressKey, selection, source]);

  const data = quote.data;
  const serverLines = data?.cart?.lines || [];
  const documents = data?.legal?.documents || [];
  const missing = missingFields(form);
  const allAccepted = documents.length > 0 && documents.every((d) => accepted[d.type]);
  const payment = (data?.paymentMethods || []).find((p) => p.code === paymentMethod);
  const cartReady = Boolean(data?.cart?.ready);
  const total = data?.summary?.grandTotalCents;
  const canSubmit =
    Boolean(data?.canPlace) &&
    quote.status === "ready" &&
    cartReady &&
    Number.isInteger(total) &&
    payment?.available === true &&
    allAccepted &&
    !missing.length &&
    !placing.busy;

  const set = (key) => (value) => setForm((f) => ({ ...f, [key]: value }));
  const invalid = useMemo(() => (touched ? new Set(missing.map((m) => m.key)) : new Set()), [touched, missing]);

  async function placeOrder() {
    setTouched(true);
    if (!canSubmit || !source.placeOrder) return;
    setPlacing({ busy: true, error: null });
    const signature = JSON.stringify([linesKey, addressKey, selection, paymentMethod, total]);
    const idempotencyKey = checkoutKeyFor(scope, signature, sessionStore());
    try {
      const res = await source.placeOrder(
        placeOrderBody({
          form,
          lines: cart.lines,
          selection,
          paymentMethod,
          acceptedDocuments: documents.filter((d) => accepted[d.type]).map((d) => d.type),
          expectedTotalCents: total,
          idempotencyKey,
        })
      );
      clearCheckoutKey(scope, sessionStore());
      cart.clear();
      // cardul: spre pagina securizată Stripe; comanda devine plătită doar după confirmarea serverului (webhook)
      if (res.paymentMethod === "CARD") {
        saveOrderToken(res.orderId, res.accessToken, sessionStore());
        if (res.payment?.redirectUrl) {
          window.location.assign(res.payment.redirectUrl);
          return;
        }
      }
      window.location.assign(`${paths.order(res.orderId)}#t=${res.accessToken}`);
    } catch (error) {
      const body = error?.data || {};
      // prețul / stocul / transportul s-au schimbat: sumarul se reface, clientul verifică și confirmă din nou
      setPlacing({ busy: false, error: body.message || "Comanda nu a putut fi plasată. Încearcă din nou." });
      if (error?.status === 409) setSelection((s) => ({ ...s }));
    }
  }

  if (!cart.lines.length) {
    return (
      <div className={styles.page} data-testid="sf-checkout-page">
        <h1 className={styles.pageTitle}>Finalizarea comenzii</h1>
        <div className={styles.cartEmpty}>
          <p>Coșul este gol.</p>
          <a className={styles.button} href={paths.products()}>
            Vezi produsele
          </a>
        </div>
      </div>
    );
  }

  if (quote.status === "error") {
    const closed = quote.error?.status === 410 || quote.error?.status === 404;
    return (
      <div className={styles.page} data-testid="sf-checkout-page">
        <h1 className={styles.pageTitle}>Finalizarea comenzii</h1>
        <p role="alert">{closed ? "Magazinul nu acceptă comenzi momentan." : quote.error?.data?.message || "Nu am putut pregăti comanda. Încearcă din nou."}</p>
        <a href={paths.cart}>Înapoi la coș</a>
      </div>
    );
  }

  const shipping = data?.shipping;
  return (
    <div className={styles.page} data-testid="sf-checkout-page">
      <nav aria-label="Navigare" className={styles.crumbs}>
        <a href={paths.home}>Acasă</a>
        <span aria-hidden="true">›</span>
        <a href={paths.cart}>Coș</a>
        <span aria-hidden="true">›</span>
        <span aria-current="page">Finalizare</span>
      </nav>
      <h1 className={styles.pageTitle}>Finalizarea comenzii</h1>
      {preview ? <p className={styles.previewNote}>Previzualizare: poți completa și verifica pașii, dar nu se plasează comenzi și stocul nu se modifică.</p> : null}
      {data?.testNotice ? (
        <p className={styles.previewNote} role="note" data-testid="sf-co-test">
          <strong>{data.testNotice}</strong>
        </p>
      ) : null}
      {notices.length ? (
        <div className={styles.cartNotice} role="status">
          <p>Unele produse din coș s-au modificat:</p>
          <ul>
            {notices.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className={styles.cartLayout}>
        <form className={styles.customization} onSubmit={(e) => (e.preventDefault(), placeOrder())} noValidate>
          <fieldset className={styles.field}>
            <legend className={styles.fieldGroupTitle}>Cumpărător</legend>
            <div className={styles.choices} role="radiogroup" aria-label="Tip client">
              {[
                ["PF", "Persoană fizică"],
                ["PJ", "Firmă (factură pe firmă)"],
              ].map(([value, label]) => (
                <button key={value} type="button" role="radio" aria-checked={form.customerType === value} className={styles.choice} onClick={() => set("customerType")(value)}>
                  {label}
                </button>
              ))}
            </div>
          </fieldset>

          <fieldset className={styles.field}>
            <legend className={styles.fieldGroupTitle}>Date de livrare</legend>
            <TextField id="sf-co-first" label="Prenume" value={form.firstName} onChange={set("firstName")} autoComplete="given-name" invalid={invalid.has("firstName")} />
            <TextField id="sf-co-last" label="Nume" value={form.lastName} onChange={set("lastName")} autoComplete="family-name" invalid={invalid.has("lastName")} />
            <TextField id="sf-co-email" label="Email" type="email" value={form.email} onChange={set("email")} autoComplete="email" invalid={invalid.has("email")} />
            <TextField id="sf-co-phone" label="Telefon" type="tel" inputMode="tel" value={form.phone} onChange={set("phone")} autoComplete="tel" invalid={invalid.has("phone")} />
            <CountyField id="sf-co-county" label="Județ" value={form.county} onChange={set("county")} invalid={invalid.has("county")} />
            <TextField id="sf-co-city" label="Localitate" value={form.city} onChange={set("city")} autoComplete="address-level2" invalid={invalid.has("city")} />
            <TextField id="sf-co-street" label="Strada, numărul, bloc, apartament" value={form.street} onChange={set("street")} autoComplete="street-address" invalid={invalid.has("street")} />
            <TextField id="sf-co-postal" label="Cod poștal" value={form.postalCode} onChange={set("postalCode")} autoComplete="postal-code" inputMode="numeric" required={false} />
          </fieldset>

          {form.customerType === "PJ" ? (
            <fieldset className={styles.field}>
              <legend className={styles.fieldGroupTitle}>Date de facturare (firmă)</legend>
              <TextField id="sf-co-company" label="Denumirea firmei" value={form.companyName} onChange={set("companyName")} autoComplete="organization" invalid={invalid.has("companyName")} />
              <TextField id="sf-co-cui" label="CUI" value={form.companyCui} onChange={set("companyCui")} invalid={invalid.has("companyCui")} />
              <TextField id="sf-co-regcom" label="Nr. Registrul Comerțului" value={form.companyRegCom} onChange={set("companyRegCom")} required={false} />
              <CountyField id="sf-co-ccounty" label="Județul sediului" value={form.companyCounty} onChange={set("companyCounty")} invalid={invalid.has("companyCounty")} />
              <TextField id="sf-co-ccity" label="Localitatea sediului" value={form.companyCity} onChange={set("companyCity")} invalid={invalid.has("companyCity")} />
              <TextField id="sf-co-cstreet" label="Adresa sediului" value={form.companyStreet} onChange={set("companyStreet")} invalid={invalid.has("companyStreet")} />
              <TextField id="sf-co-cpostal" label="Cod poștal sediu" value={form.companyPostalCode} onChange={set("companyPostalCode")} inputMode="numeric" required={false} />
            </fieldset>
          ) : null}

          <label className={styles.field} htmlFor="sf-co-notes">
            <span className={styles.fieldLabel}>Observații pentru comandă</span>
            <textarea id="sf-co-notes" className={styles.input} maxLength={1000} value={form.notes} onChange={(e) => set("notes")(e.target.value)} />
          </label>

          <fieldset className={styles.field} data-testid="sf-co-shipping">
            <legend className={styles.fieldGroupTitle}>Livrare</legend>
            {!data?.addressComplete ? (
              <p className={styles.fieldHint}>Completează adresa de livrare ca să vezi costul transportului.</p>
            ) : shipping ? (
              <div className={styles.choices} role="radiogroup" aria-label="Metoda de livrare">
                {shipping.options.map((o) => (
                  <button
                    key={o.code}
                    type="button"
                    role="radio"
                    aria-checked={selection.fulfillment === o.code}
                    className={styles.choice}
                   
                    disabled={!o.available}
                    title={o.message || undefined}
                    onClick={() => setSelection({ fulfillment: o.code, method: "HOME" })}
                  >
                    {o.label}
                    {o.available && o.priceCents != null ? ` · ${o.priceCents === 0 ? "gratuit" : formatCents(o.priceCents)}` : ""}
                  </button>
                ))}
              </div>
            ) : null}
            {shipping?.options?.filter((o) => !o.available && o.message).map((o) => (
              <p key={o.code} className={styles.fieldHint}>
                {o.label}: {o.message}
              </p>
            ))}
            {shipping?.unavailableMessage ? <p className={styles.problem}>{shipping.unavailableMessage}</p> : null}
            {data?.shippingError ? <p className={styles.problem}>{data.shippingError.message}</p> : null}
            {shipping?.notes ? <p className={styles.fieldHint}>{shipping.notes}</p> : null}
          </fieldset>

          <fieldset className={styles.field} data-testid="sf-co-payment">
            <legend className={styles.fieldGroupTitle}>Plata</legend>
            <div className={styles.choices} role="radiogroup" aria-label="Metoda de plată">
              {(data?.paymentMethods || []).map((p) => (
                <button
                  key={p.code}
                  type="button"
                  role="radio"
                  aria-checked={paymentMethod === p.code}
                  className={styles.choice}
                 
                  disabled={!p.available}
                  onClick={() => setPaymentMethod(p.code)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            {(data?.paymentMethods || []).filter((p) => !p.available && p.message).map((p) => (
              <p key={p.code} className={styles.fieldHint}>
                {p.message}
              </p>
            ))}
          </fieldset>

          {data?.legal ? (
            <fieldset className={styles.field} data-testid="sf-co-legal">
              <legend className={styles.fieldGroupTitle}>Acorduri</legend>
              <p className={styles.fieldHint}>
                Vânzător: <strong>{data.legal.seller?.name}</strong>. Platforma tehnică a magazinului: {data.legal.platform?.name}.
              </p>
              {!data.legal.final ? <p className={styles.fieldHint}>Documente provizorii, folosite doar pentru testare: vor fi înlocuite cu documentele magazinului, validate juridic.</p> : null}
              {documents.map((d) => (
                <label key={d.type} className={styles.fieldHint} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                  <input type="checkbox" checked={Boolean(accepted[d.type])} onChange={(e) => setAccepted((a) => ({ ...a, [d.type]: e.target.checked }))} />
                  <span>
                    Am citit și accept{" "}
                    {d.url ? (
                      <a href={d.url} target="_blank" rel="noopener noreferrer">
                        {d.title}
                      </a>
                    ) : (
                      d.title
                    )}{" "}
                    (versiunea {d.version}).
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
        </form>

        <aside className={styles.cartSummary} aria-label="Sumarul comenzii" aria-busy={quote.status !== "ready"}>
          <ul className={styles.cartLines}>
            {cart.lines.map((line) => {
              const server = serverLineFor(line, serverLines);
              if (!server) return null;
              const sellable = server.status === "ok" || server.status === "adjusted";
              return (
                <li key={line.key} className={styles.cartLineDetails} data-testid="sf-co-line">
                  <strong>{server.product?.title || "Produs indisponibil"}</strong>
                  {sellable ? <span>{server.qty} buc. · {formatCents(server.lineTotalCents)}</span> : null}
                  {[...(server.options || []), ...(server.customization || [])].map((r, i) => (
                    <div key={i}>
                      {r.label}: {r.value}
                    </div>
                  ))}
                  {sellable && photoQuantityNote(server, server.qty) ? <p className={styles.notice}>{photoQuantityNote(server, server.qty)}</p> : null}
                  {!sellable ? server.messages.map((m, i) => <p key={i} className={styles.problem}>{m}</p>) : null}
                </li>
              );
            })}
          </ul>
          {data?.summary ? (
            <dl>
              <div>
                <dt>Subtotal</dt>
                <dd>{formatCents(data.summary.subtotalCents)}</dd>
              </div>
              {data.summary.discountCents > 0 ? (
                <div>
                  <dt>Reduceri</dt>
                  <dd>−{formatCents(data.summary.discountCents)}</dd>
                </div>
              ) : null}
              <div>
                <dt>Transport</dt>
                <dd>{data.summary.shippingCents == null ? "—" : data.summary.shippingCents === 0 ? "Gratuit" : formatCents(data.summary.shippingCents)}</dd>
              </div>
              <div className={styles.cartTotal}>
                <dt>Total</dt>
                <dd data-testid="sf-co-total">{Number.isInteger(total) ? formatCents(total) : "—"}</dd>
              </div>
            </dl>
          ) : (
            <p className={styles.state} role="status">
              Se calculează…
            </p>
          )}
          {!cartReady && data ? <p className={styles.problem}>Elimină din coș produsele indisponibile ca să poți continua.</p> : null}
          {touched && missing.length ? <p className={styles.fieldError}>Completează: {missing.map((m) => m.label).join(", ")}.</p> : null}
          {touched && !missing.length && data?.addressMessage ? <p className={styles.fieldError} role="alert">{data.addressMessage}</p> : null}
          {touched && documents.length && !allAccepted ? <p className={styles.fieldError}>Bifează acordurile ca să plasezi comanda.</p> : null}
          {placing.error ? (
            <p className={styles.fieldError} role="alert" data-testid="sf-co-error">
              {placing.error}
            </p>
          ) : null}
          <button type="button" className={styles.cartButton} onClick={placeOrder} disabled={!data?.canPlace || placing.busy} data-testid="sf-co-place">
            {placing.busy ? "Se plasează comanda…" : "Plasează comanda"}
          </button>
          {data && !data.canPlace ? <p className={styles.cartNote}>{data.placeMessage}</p> : null}
          <a href={paths.cart} className={styles.cartContinue}>
            Înapoi la coș
          </a>
        </aside>
      </div>
    </div>
  );
}
