// „Canale de vânzare” (Setări -> Marketplace și magazine): fiecare magazin, canalul lui de vânzare și
// participarea în Artfest Marketplace. Serverul decide ce e permis (marketplaceParticipation.js);
// interfața doar afișează și cere confirmare la retragere.

import { useCallback, useEffect, useState } from "react";
import { api } from "../../../../lib/api";
import {
  SALES_CHANNELS_API,
  dependencyLines,
  marketplaceRowAction,
  marketplaceRowState,
  optOutConfirmation,
  ownStoreChannelLabel,
  percent,
  SUPPORT_URL,
} from "./salesChannelsView.js";
import styles from "./SalesChannels.module.css";

export default function SalesChannels() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [blocked, setBlocked] = useState(null);

  const load = useCallback(async () => {
    setError("");
    try {
      setData(await api(SALES_CHANNELS_API));
    } catch (e) {
      setError(e?.message || "Nu am putut încărca canalele de vânzare.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function save(store, participate) {
    setBusy(store.id);
    setError("");
    setBlocked(null);
    try {
      const next = await api(`${SALES_CHANNELS_API}/${encodeURIComponent(store.id)}`, {
        method: "PATCH",
        body: { participate },
      });
      setData(next);
      setConfirm(null);
    } catch (e) {
      const body = e?.data || e?.body || {};
      if (body.error === "marketplace_dependencies" || e?.code === "marketplace_dependencies") {
        setBlocked({ store, message: body.message || e?.message, lines: dependencyLines(body.dependencies) });
        setConfirm(null);
      } else {
        setError(e?.message || "Alegerea nu a putut fi salvată.");
      }
    } finally {
      setBusy(null);
    }
  }

  if (!data && !error) return <p className={styles.muted}>Se încarcă…</p>;

  const commission = data?.commission || {};
  const marketplace = percent(commission.marketplaceBps);
  const own = commission.byChannel ? percent(commission.ownStoreBps) : null;
  // Basic (fără drept de alegere): domeniul propriu nu e disponibil, deci fără procent
  const ownLabel = own ? ownStoreChannelLabel(own, data?.canChoose === true) : null;

  return (
    <section className={styles.wrap} aria-labelledby="sales-channels-title">
      <header className={styles.head}>
        <h2 id="sales-channels-title">Canale de vânzare</h2>
        <p className={styles.muted}>
          Alegi, pentru fiecare magazin, dacă vinde și în Artfest Marketplace. Domeniul propriu și marketplace-ul pot
          funcționa împreună sau separat.
        </p>
      </header>

      {error ? <p className={styles.error} role="alert">{error}</p> : null}

      {data && !data.supported ? (
        <p className={styles.notice}>Alegerea canalelor de vânzare nu este încă disponibilă.</p>
      ) : null}

      {data?.supported && !data.stores.length ? <p className={styles.muted}>Nu ai încă un magazin de produse.</p> : null}

      {blocked ? (
        <div className={styles.notice} role="alert">
          <p>
            <strong>„{blocked.store.name}” nu poate fi retras acum din marketplace.</strong>{" "}
            {blocked.message || "Are promovări sau colaborări în curs care se bazează pe prezența lui în marketplace."}
          </p>
          <p>Ce împiedică retragerea:</p>
          <ul data-testid="sales-channel-dependencies">{blocked.lines.map((l, i) => <li key={`${i}-${l}`}>{l}</li>)}</ul>
          <p>Campaniile încheiate și colaborările finalizate nu blochează retragerea.</p>
          <div className={styles.actions}>
            <a className={styles.primary} href={SUPPORT_URL}>Contactează echipa Artfest</a>
            <button type="button" className={styles.secondary} onClick={() => setBlocked(null)}>Am înțeles</button>
          </div>
        </div>
      ) : null}

      <ul className={styles.list}>
        {data?.stores?.map((store) => {
          const state = marketplaceRowState(store);
          const action = marketplaceRowAction(store);
          return (
            <li key={store.id} className={styles.store} data-testid="sales-channel-store">
              <p className={styles.storeName}>{store.name}</p>
              <dl className={styles.channels}>
                <div>
                  <dt>Artfest Marketplace{marketplace ? ` · comision ${marketplace}` : ""}</dt>
                  <dd className={styles[state.tone]}>{state.label}</dd>
                </div>
                {ownLabel ? (
                  <div>
                    <dt>{ownLabel.title}</dt>
                    <dd>{ownLabel.detail}</dd>
                  </div>
                ) : null}
              </dl>
              {action.kind === "opt_out" ? (
                <button
                  type="button"
                  className={styles.secondary}
                  disabled={busy === store.id}
                  onClick={() => setConfirm(store)}
                >
                  {action.label}
                </button>
              ) : null}
              {action.kind === "opt_in" ? (
                <button type="button" className={styles.primary} disabled={busy === store.id} onClick={() => save(store, true)}>
                  {busy === store.id ? "Se salvează…" : action.label}
                </button>
              ) : null}
              {action.note ? <p className={styles.muted}>{action.note}</p> : null}
            </li>
          );
        })}
      </ul>

      {confirm ? (
        <ConfirmOptOut
          text={optOutConfirmation(confirm, commission)}
          busy={busy === confirm.id}
          onCancel={() => setConfirm(null)}
          onConfirm={() => save(confirm, false)}
        />
      ) : null}
    </section>
  );
}

function ConfirmOptOut({ text, busy, onCancel, onConfirm }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !busy && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  return (
    <div className={styles.backdrop} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="opt-out-title">
        <h3 id="opt-out-title">{text.title}</h3>
        <ul>{text.points.map((p) => <li key={p}>{p}</li>)}</ul>
        <div className={styles.actions}>
          <button type="button" className={styles.secondary} onClick={onCancel} disabled={busy} autoFocus>
            Renunță
          </button>
          <button type="button" className={styles.danger} onClick={onConfirm} disabled={busy}>
            {busy ? "Se salvează…" : text.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
