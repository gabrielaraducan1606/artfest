// src/features/aiCredits/AiCreditPacksDialog.jsx
//
// „Adaugă credite AI”: pachetele ACTIVE (din Admin) ca și carduri selectabile - credite, preț, preț pe credit -,
// rezumatul pachetului ales și suma totală, condițiile o singură dată. „Continuă la plată” e activ DOAR cu un pachet
// valid ales și cumpărarea disponibilă în acest mediu (serverul: purchaseAvailable / purchaseBlockers). Plata: Stripe
// Checkout (POST /purchase, plată unică); creditele se adaugă doar după confirmarea plății (webhook), o singură dată.

import { useEffect, useRef, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { api } from "../../lib/api";
import styles from "./AiCreditsPanel.module.css";
import { AI_CREDITS_BASE, PURCHASE_TERMS, cleanReturnPath, formatPrice, packCard, purchaseBlockedText } from "./aiCreditsView.js";

export default function AiCreditPacksDialog({ onClose, onStarted }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // aceeași cheie pentru dublu-click / reîncercare: o singură plată
  const keyRef = useRef(globalThis.crypto?.randomUUID?.() || String(Date.now()));
  const closeRef = useRef(null);

  useEffect(() => {
    let alive = true;
    api(`${AI_CREDITS_BASE}/packs`)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setSelected(d?.packs?.[0]?.pack?.id || null);
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const items = (data?.packs || []).map(packCard).filter(Boolean);
  const current = items.find((p) => p.id === selected) || null;
  const canPay = Boolean(data?.purchaseAvailable && current && !busy);
  const blocked = data ? purchaseBlockedText(data.purchaseAvailable ? [] : data.purchaseBlockers || ["switch_off"]) : "";

  async function startCheckout() {
    if (!canPay) return;
    setBusy(true);
    setError("");
    try {
      const out = await api(`${AI_CREDITS_BASE}/purchase`, {
        method: "POST",
        headers: { "Idempotency-Key": `${keyRef.current}:${current.id}` },
        body: { packId: current.id, returnPath: cleanReturnPath(window.location.pathname, window.location.search) },
      });
      if (!out?.url) throw new Error("Plata nu a putut fi pornită.");
      onStarted?.();
      window.location.assign(out.url);
    } catch (e) {
      setError(e?.data?.message || e?.message || "Plata nu a putut fi pornită. Încearcă din nou.");
      setBusy(false);
    }
  }

  return (
    <div className={styles.overlay} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="ai-packs-title">
        <div className={styles.dialogHead}>
          <div>
            <h2 id="ai-packs-title" className={styles.dialogTitle}>Adaugă credite AI</h2>
            <p className={styles.dialogLead}>Alege un pachet. Plătești o singură dată, prin plata securizată Stripe.</p>
          </div>
          <button ref={closeRef} type="button" className={styles.secondary} onClick={onClose}>Închide</button>
        </div>

        {failed ? <p className={styles.error}>Pachetele nu au putut fi încărcate. Încearcă din nou mai târziu.</p> : null}
        {!failed && !data ? <p className={styles.dialogLead}>Se încarcă…</p> : null}

        {items.length ? (
          <fieldset className={styles.packGrid}>
            <legend>Pachete disponibile</legend>
            {items.map((p) => {
              const isSel = p.id === selected;
              return (
                <label key={p.id} className={`${styles.pack} ${isSel ? styles.packSelected : ""}`}>
                  <input type="radio" name="ai-pack" value={p.id} checked={isSel} onChange={() => setSelected(p.id)} />
                  {isSel ? <CheckCircle2 size={18} aria-hidden="true" className={styles.packCheck} /> : null}
                  <span className={styles.packCredits}>{p.packCredits}</span>
                  <span className={styles.packName}>{p.name}</span>
                  <span className={styles.packPrice}>{p.price}</span>
                  {p.unitText ? <span className={styles.packUnit}>{p.unitText}</span> : null}
                </label>
              );
            })}
          </fieldset>
        ) : null}

        {current ? (
          <dl className={styles.summary} aria-live="polite">
            <div className={styles.summaryRow}><dt>Pachet ales</dt><dd>{current.name} · {current.packCredits}</dd></div>
            <div className={styles.summaryRow}><dt>Credite disponibile după plată</dt><dd>{current.availableAfter}</dd></div>
            <div className={`${styles.summaryRow} ${styles.summaryTotal}`}><dt>Total de plată</dt><dd>{formatPrice(current.priceCents, current.currency)}</dd></div>
          </dl>
        ) : null}

        {items.length ? (
          <ul className={styles.terms}>
            {PURCHASE_TERMS.map((t) => (
              <li key={t}>{t}</li>
            ))}
            <li>Creditele cumpărate nu expiră; cele lunare din abonament expiră la sfârșitul lunii.</li>
          </ul>
        ) : null}

        {/* un singur mesaj când nu se poate cumpăra */}
        {blocked ? <p className={styles.blocked} role="status">{blocked}</p> : null}
        {error ? <p className={styles.error} role="alert">{error}</p> : null}

        <div className={styles.dialogActions}>
          <button type="button" className={styles.secondary} onClick={onClose}>Renunță</button>
          <button type="button" className={styles.primary} disabled={!canPay} onClick={startCheckout}>
            {busy ? "Se deschide plata…" : current ? `Continuă la plată · ${formatPrice(current.priceCents, current.currency)}` : "Continuă la plată"}
          </button>
        </div>
      </div>
    </div>
  );
}
