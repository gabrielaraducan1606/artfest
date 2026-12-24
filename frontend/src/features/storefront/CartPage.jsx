// src/features/storefront/CartPage.jsx
//
// Coșul magazinului independent (/cos). Liniile vin din browser (useStorefrontCart), dar tot ce se afișează
// despre preț, reducere, stoc și disponibilitate vine din validarea serverului (source.cart), refăcută la
// fiecare deschidere și la fiecare modificare. Modificările (preț schimbat, cantitate redusă, produs
// indisponibil) se anunță clar o dată, apoi coșul păstrat se actualizează.
// „Continuă spre finalizare” duce la pagina de checkout a magazinului (CheckoutPage), doar cu un coș valid.

import { useEffect, useRef, useState } from "react";
import { storefrontStyles as styles } from "../storeBuilder/Storefront.jsx";
import { formatCents, linesForServer, reconcileWithServer, serverLineFor } from "./storefrontCart.js";
import { photoQuantityNote } from "./checkoutLogic.js";

const STATUS_TONE = { ok: "", adjusted: "notice", unavailable: "problem", invalid: "problem" };

function LineDetails({ server }) {
  const rows = [...(server?.options || []), ...(server?.customization || [])];
  if (!rows.length) return null;
  return (
    <dl className={styles.cartLineDetails}>
      {rows.map((r, i) => (
        <div key={i}>
          <dt>{r.label}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export default function CartPage({ source, cart, paths, preview }) {
  const [state, setState] = useState({ status: "loading", data: null, error: null });
  const [notices, setNotices] = useState([]);
  const [confirmClear, setConfirmClear] = useState(false);
  const requestRef = useRef(0);
  const linesKey = JSON.stringify(linesForServer(cart.lines));

  useEffect(() => {
    if (!cart.lines.length) {
      setState({ status: "ready", data: { lines: [], summary: null }, error: null });
      return;
    }
    const id = ++requestRef.current;
    setState((s) => ({ ...s, status: s.data ? "refreshing" : "loading" }));
    source
      .cart(JSON.parse(linesKey))
      .then((data) => {
        if (id !== requestRef.current) return;
        setState({ status: "ready", data, error: null });
        // schimbările se anunță o dată, apoi devin starea păstrată (cantitate redusă, prețul actual)
        const changed = (data.lines || []).filter((l) => l.status === "adjusted").flatMap((l) => l.messages.map((m) => `${l.product?.title || "Produs"}: ${m}`));
        if (changed.length) setNotices(changed);
        const next = reconcileWithServer(cart.lines, data.lines || []);
        if (JSON.stringify(linesForServer(next)) !== linesKey) cart.replace(next);
      })
      .catch((error) => id === requestRef.current && setState({ status: "error", data: null, error }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linesKey, source]);

  const serverLines = state.data?.lines || [];
  const summary = state.data?.summary;

  if (state.status === "error") {
    const closed = state.error?.status === 410 || state.error?.status === 404;
    return (
      <div className={styles.page}>
        <h1 className={styles.pageTitle}>Coșul tău</h1>
        <p role="alert">{closed ? "Magazinul nu acceptă comenzi momentan." : "Nu am putut verifica produsele din coș. Încearcă din nou."}</p>
      </div>
    );
  }

  return (
    <div className={styles.page} data-testid="sf-cart">
      <nav aria-label="Navigare" className={styles.crumbs}>
        <a href={paths.home}>Acasă</a>
        <span aria-hidden="true">›</span>
        <span aria-current="page">Coș</span>
      </nav>
      <h1 className={styles.pageTitle}>Coșul tău</h1>
      {preview ? (
        <p className={styles.previewNote}>Previzualizare: acesta este coșul tău de test, separat de coșul clienților. Nu se creează comenzi și stocul nu se modifică.</p>
      ) : null}

      {notices.length ? (
        <div className={styles.cartNotice} role="status" data-testid="sf-cart-notices">
          <p>Unele produse din coș s-au modificat:</p>
          <ul>
            {notices.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {!cart.lines.length ? (
        <div className={styles.cartEmpty}>
          <p>Coșul este gol.</p>
          <a className={styles.button} href={paths.products()}>
            Vezi produsele
          </a>
        </div>
      ) : state.status === "loading" ? (
        <p className={styles.state} role="status">
          Se verifică produsele…
        </p>
      ) : (
        <div className={styles.cartLayout}>
          <ul className={styles.cartLines} aria-busy={state.status === "refreshing"}>
            {cart.lines.map((line) => {
              const server = serverLineFor(line, serverLines);
              if (!server) return null;
              const sellable = server.status === "ok" || server.status === "adjusted";
              const tone = STATUS_TONE[server.status] || "";
              const image = server.product?.image;
              return (
                <li key={line.key} className={styles.cartLine} data-status={server.status} data-testid="sf-cart-line">
                  {server.product ? (
                    <a href={paths.product(server.product.id)} className={styles.cartLineImage} aria-hidden="true" tabIndex={-1}>
                      {image ? <img src={image} alt="" loading="lazy" /> : null}
                    </a>
                  ) : (
                    <span className={styles.cartLineImage} aria-hidden="true" />
                  )}
                  <div className={styles.cartLineMain}>
                    {server.product ? (
                      <a href={paths.product(server.product.id)} className={styles.cartLineTitle}>
                        {server.product.title}
                      </a>
                    ) : (
                      <span className={styles.cartLineTitle}>Produs indisponibil</span>
                    )}
                    <LineDetails server={server} />
                    {sellable ? (
                      <p className={styles.cartLinePrice}>
                        {server.originalUnitPriceCents ? <s className={styles.oldPrice}>{formatCents(server.originalUnitPriceCents)}</s> : null}{" "}
                        {formatCents(server.unitPriceCents)} / buc.
                        {server.discountPercent ? <span className={styles.discount}>-{server.discountPercent}%</span> : null}
                      </p>
                    ) : null}
                    {sellable && photoQuantityNote(server, line.qty) ? (
                      <p className={styles.notice} role="note">
                        {photoQuantityNote(server, line.qty)}
                      </p>
                    ) : null}
                    {server.status !== "ok" && server.status !== "adjusted"
                      ? server.messages.map((m, i) => (
                          <p key={i} className={tone ? styles[tone] : undefined}>
                            {m}
                          </p>
                        ))
                      : null}
                    <div className={styles.cartLineActions}>
                      {sellable ? (
                        <div className={styles.qty} role="group" aria-label={`Cantitate ${server.product?.title || ""}`}>
                          <button type="button" aria-label="Scade cantitatea" disabled={line.qty <= 1} onClick={() => cart.setQty(line.key, line.qty - 1)}>
                            −
                          </button>
                          <input
                            type="number"
                            inputMode="numeric"
                            min={1}
                            max={server.maxQty}
                            value={line.qty}
                            aria-label="Cantitate"
                            onChange={(e) => cart.setQty(line.key, Math.min(server.maxQty, Math.max(1, Number.parseInt(e.target.value, 10) || 1)))}
                          />
                          <button type="button" aria-label="Crește cantitatea" disabled={line.qty >= server.maxQty} onClick={() => cart.setQty(line.key, line.qty + 1)}>
                            +
                          </button>
                        </div>
                      ) : null}
                      <button type="button" className={styles.linkButton} onClick={() => cart.remove(line.key)}>
                        Elimină
                      </button>
                    </div>
                  </div>
                  {sellable ? <p className={styles.cartLineTotal}>{formatCents(server.lineTotalCents)}</p> : null}
                </li>
              );
            })}
          </ul>

          <aside className={styles.cartSummary} aria-label="Sumar coș">
            {summary ? (
              <dl>
                <div>
                  <dt>Subtotal</dt>
                  <dd>{formatCents(summary.subtotalCents)}</dd>
                </div>
                {summary.discountCents > 0 ? (
                  <div>
                    <dt>Reduceri</dt>
                    <dd>−{formatCents(summary.discountCents)}</dd>
                  </div>
                ) : null}
                <div className={styles.cartTotal}>
                  <dt>Total produse</dt>
                  <dd data-testid="sf-cart-total">{formatCents(summary.totalCents)}</dd>
                </div>
              </dl>
            ) : null}
            <p className={styles.cartNote}>Transportul se calculează la finalizarea comenzii.</p>
            {serverLines.length && serverLines.every((l) => l.status === "ok" || l.status === "adjusted") ? (
              <a className={styles.cartButton} href={paths.checkout} data-testid="sf-checkout">
                Continuă spre finalizarea comenzii
              </a>
            ) : (
              <>
                <button type="button" className={styles.cartButton} disabled aria-describedby="sf-checkout-note" data-testid="sf-checkout">
                  Continuă spre finalizarea comenzii
                </button>
                <p id="sf-checkout-note" className={styles.cartNote}>
                  Elimină din coș produsele indisponibile ca să poți continua.
                </p>
              </>
            )}
            {state.data?.checkout?.message ? <p className={styles.cartNote}>{state.data.checkout.message}</p> : null}
            {confirmClear ? (
              <p className={styles.cartClear}>
                Golești coșul?{" "}
                <button type="button" className={styles.linkButton} onClick={() => (cart.clear(), setConfirmClear(false), setNotices([]))}>
                  Da, golește
                </button>{" "}
                <button type="button" className={styles.linkButton} onClick={() => setConfirmClear(false)}>
                  Nu
                </button>
              </p>
            ) : (
              <button type="button" className={styles.linkButton} onClick={() => setConfirmClear(true)}>
                Golește coșul
              </button>
            )}
            <a href={paths.products()} className={styles.cartContinue}>
              Continuă cumpărăturile
            </a>
          </aside>
        </div>
      )}
      {!cart.persisted ? <p className={styles.cartNote}>Browserul nu permite păstrarea coșului: produsele rămân doar cât timp pagina este deschisă.</p> : null}
    </div>
  );
}
