// src/pages/Vendor/Subscription/SubscriptionOverview.jsx
import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, CreditCard, ExternalLink, Info, Loader2 } from "lucide-react";
import { api } from "../../../lib/api";
import styles from "./VendorSubscriptionPlans.module.css";
import {
  cancelConfirmation,
  describeSubscription,
  fiscalInvoiceLabel,
  formatDate,
  formatLei,
  paymentStatusLabel,
  periodLabel,
} from "./subscriptionView.js";
import {
  BASIC_RETURN_CHOICES,
  SALES_CHANNELS_API,
  storesAwaitingBasicChoice,
} from "../Settings/salesChannels/salesChannelsView.js";

/** Starea abonamentului: plan, preț, plăți, expirare, grație și acțiunile permise de server. */
export function CurrentSubscription({ subscription, error, busy, onReload, onAction }) {
  const [confirming, setConfirming] = useState(false);
  // magazinele retrase din marketplace: la revenirea pe Basic se cere alegerea (implicit: preferința rămâne)
  const [returnStores, setReturnStores] = useState([]);
  const [returnChoice, setReturnChoice] = useState(BASIC_RETURN_CHOICES.KEEP);
  const [returnError, setReturnError] = useState("");
  useEffect(() => {
    if (!confirming) return undefined;
    let alive = true;
    setReturnChoice(BASIC_RETURN_CHOICES.KEEP);
    setReturnError("");
    api(SALES_CHANNELS_API)
      .then((channels) => alive && setReturnStores(storesAwaitingBasicChoice(channels)))
      .catch(() => alive && setReturnStores([]));
    return () => {
      alive = false;
    };
  }, [confirming]);

  if (!subscription) {
    return error ? (
      <section className={styles.current} role="alert">
        <span className={styles.currentMuted}>{error}</span>
        <button type="button" className={styles.btnGhost} onClick={onReload}>
          Reîncearcă
        </button>
      </section>
    ) : (
      <section className={styles.current} aria-busy="true">
        <Loader2 size={18} className={styles.spin} aria-hidden="true" />
        <span className={styles.currentMuted}>Se încarcă abonamentul tău…</span>
      </section>
    );
  }

  const view = describeSubscription(subscription);
  const { actions } = subscription;

  return (
    <section className={styles.overview} aria-labelledby="current-plan-title">
      <div className={styles.overviewHead}>
        <span className={styles.currentLabel} id="current-plan-title">
          Abonamentul meu
        </span>
        <div className={styles.currentRow}>
          <strong className={styles.currentName}>{subscription.plan.name}</strong>
          <span className={view.warning ? styles.badgeWarning : styles.badgeCurrent}>
            {view.warning ? <AlertTriangle size={12} aria-hidden="true" /> : <Check size={12} aria-hidden="true" />}{" "}
            {view.statusLabel}
          </span>
        </div>
      </div>

      {view.notice && (
        <p className={view.warning ? styles.noticeWarning : styles.notice} role={view.warning ? "alert" : undefined}>
          {view.notice}
        </p>
      )}

      <dl className={styles.facts}>
        {view.facts.map(([label, text]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>

      <div className={styles.actions}>
        {!subscription.hasSubscription && (
          <button type="button" className={styles.btnPrimary} disabled={busy} onClick={() => onAction("basic")}>
            Activează planul gratuit
          </button>
        )}
        {subscription.payUrl && (
          <a className={styles.btnPrimary} href={subscription.payUrl}>
            {subscription.pendingChange ? "Plătește diferența" : "Plătește acum"}
          </a>
        )}
        {actions.reactivate && (
          <button type="button" className={styles.btnPrimary} disabled={busy} onClick={() => onAction("reactivate")}>
            Reactivează abonamentul
          </button>
        )}
        {subscription.scheduledChange && (
          <button type="button" className={styles.btnGhost} disabled={busy} onClick={() => onAction("change/cancel")}>
            Păstrează planul {subscription.plan.name}
          </button>
        )}
        {actions.cancel && !confirming && (
          <button type="button" className={styles.btnGhost} disabled={busy} onClick={() => setConfirming(true)}>
            Anulează abonamentul
          </button>
        )}
      </div>

      {confirming && actions.cancel && (
        <div className={styles.confirm} role="group" aria-label="Confirmă anularea">
          <p>{cancelConfirmation(subscription)}</p>
          <BasicReturnChoice stores={returnStores} choice={returnChoice} onChoice={setReturnChoice} />
          {returnError ? <p className={styles.noticeWarning} role="alert">{returnError}</p> : null}
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.btnPrimary}
              disabled={busy}
              onClick={async () => {
                await onAction("cancel");
                // „Continuă să vinzi gratuit pe Artfest”: doar la alegerea explicită; altfel preferința rămâne
                if (returnChoice === BASIC_RETURN_CHOICES.CONTINUE && returnStores.length) {
                  const failed = [];
                  for (const store of returnStores) {
                    await api(`${SALES_CHANNELS_API}/${encodeURIComponent(store.id)}`, {
                      method: "PATCH",
                      body: { participate: true },
                    }).catch(() => failed.push(store.name));
                  }
                  if (failed.length) {
                    setReturnError(`Anularea s-a salvat, dar nu am putut readuce în marketplace: ${failed.join(", ")}. Încearcă din Setări -> Marketplace și magazine.`);
                    return;
                  }
                }
                setConfirming(false);
              }}
            >
              Confirmă anularea
            </button>
            <button type="button" className={styles.btnGhost} disabled={busy} onClick={() => setConfirming(false)}>
              Renunță
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Istoricul plăților + cardul. Apare doar după prima legătură cu Stripe. */
export function SubscriptionPayments({ refreshKey, busy, onChangeCard }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      setData(await api("/api/billing/subscription/payments"));
    } catch (e) {
      setError(e?.message || "Nu am putut încărca plățile.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  return (
    <section className={styles.overview} aria-labelledby="payments-title">
      <h3 id="payments-title" className={styles.sectionTitle}>
        Plăți și facturi
      </h3>

      {error ? (
        <div className={styles.actions} role="alert">
          <span className={styles.currentMuted}>{error}</span>
          <button type="button" className={styles.btnGhost} onClick={load}>
            Reîncearcă
          </button>
        </div>
      ) : !data ? (
        <span className={styles.currentMuted} aria-busy="true">
          Se încarcă plățile…
        </span>
      ) : (
        <>
          <div className={styles.cardRow}>
            <CreditCard size={18} aria-hidden="true" />
            <span>
              {data.card
                ? `${data.card.brand.toUpperCase()} •••• ${data.card.last4}, expiră ${String(data.card.expMonth).padStart(2, "0")}/${data.card.expYear}`
                : "Niciun card salvat"}
            </span>
            <button type="button" className={styles.btnGhost} disabled={busy} onClick={onChangeCard}>
              Schimbă cardul
            </button>
          </div>

          {data.payments.length ? (
            <ul className={styles.payments}>
              {data.payments.map((p) => (
                <li key={p.id}>
                  <span>{formatDate(p.date)}</span>
                  <strong>{formatLei(p.amountCents)}</strong>
                  <span>
                    {paymentStatusLabel(p.status)}
                    {p.fiscalInvoice && <small className={styles.fiscalStatus}>{fiscalInvoiceLabel(p.fiscalInvoice)}</small>}
                  </span>
                  {p.url && (
                    <a href={p.url} target="_blank" rel="noreferrer">
                      Document de plată <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <span className={styles.currentMuted}>Nu există încă plăți.</span>
          )}

          {data.fiscalInvoices.length > 0 && (
            <ul className={styles.payments} aria-label="Facturi fiscale">
              {data.fiscalInvoices.map((i) => (
                <li key={i.id}>
                  <span>{formatDate(i.issueDate)}</span>
                  <strong>{formatLei(i.totalGross * 100)}</strong>
                  <span>
                    Factura {[i.series, i.number].filter(Boolean).join(" ")}
                  </span>
                  <a href={`/api/vendors/me/invoices/${i.id}/pdf`} target="_blank" rel="noreferrer">
                    Descarcă <ExternalLink size={13} aria-hidden="true" />
                  </a>
                </li>
              ))}
            </ul>
          )}

          <p className={styles.footnote}>
            <Info size={14} aria-hidden="true" />
            <span>Documentul de plată confirmă încasarea prin Stripe și nu este factură fiscală.</span>
          </p>
        </>
      )}
    </section>
  );
}

/** Costul și data schimbării, calculate de server, înainte de confirmare. */
export function ChangeConfirmation({ preview, busy, onConfirm, onClose }) {
  const price = `${formatLei(preview.priceCents)}${periodLabel(preview.period)}`;
  return (
    <div className={styles.confirm} role="group" aria-label="Confirmă schimbarea planului">
      <p>
        {preview.mode === "now" ? (
          <>
            Treci acum pe <strong>{preview.planName}</strong> ({price}). Plătești azi{" "}
            <strong>{formatLei(preview.amountDueCents)}</strong>: prețul noului plan minus partea nefolosită din perioada
            deja plătită. Planul se schimbă după confirmarea plății.
          </>
        ) : (
          <>
            Treci pe <strong>{preview.planName}</strong> ({price}) din <strong>{formatDate(preview.effectiveAt)}</strong>,
            la finalul perioadei deja plătite. Azi nu plătești nimic și păstrezi beneficiile actuale până atunci.
          </>
        )}{" "}
        Comenzile deja plasate își păstrează comisionul.
      </p>
      <div className={styles.actions}>
        <button type="button" className={styles.btnPrimary} disabled={busy} onClick={onConfirm}>
          {preview.mode === "now" ? "Plătește și schimbă planul" : "Programează schimbarea"}
        </button>
        <button type="button" className={styles.btnGhost} disabled={busy} onClick={onClose}>
          Renunță
        </button>
      </div>
    </div>
  );
}

/** La revenirea pe Basic: magazinele retrase din marketplace aleg explicit; fără alegere, preferința rămâne. */
function BasicReturnChoice({ stores, choice, onChoice }) {
  if (!stores.length) return null;
  const names = stores.map((s) => `„${s.name}”`).join(", ");
  return (
    <fieldset className={styles.confirm} data-testid="basic-return-choice">
      <legend>
        {stores.length === 1 ? `Magazinul ${names} nu apare acum` : `Magazinele ${names} nu apar acum`} în Artfest
        Marketplace. Ce se întâmplă pe Basic?
      </legend>
      <label>
        <input
          type="radio"
          name="basic-return"
          checked={choice === BASIC_RETURN_CHOICES.CONTINUE}
          onChange={() => onChoice(BASIC_RETURN_CHOICES.CONTINUE)}
        />{" "}
        <strong>Continuă să vinzi gratuit pe Artfest</strong>: produsele revin în marketplace din acest moment, cu
        comision 5% pe comenzi.
      </label>
      <label>
        <input
          type="radio"
          name="basic-return"
          checked={choice === BASIC_RETURN_CHOICES.KEEP}
          onChange={() => onChoice(BASIC_RETURN_CHOICES.KEEP)}
        />{" "}
        <strong>Păstrează magazinul nepublicat</strong>: rămâne în afara marketplace-ului; îl poți readuce oricând din
        Setări → Marketplace și magazine.
      </label>
    </fieldset>
  );
}
