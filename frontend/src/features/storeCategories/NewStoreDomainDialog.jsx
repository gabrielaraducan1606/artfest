// Alegerea domeniului de activitate AL UNUI MAGAZIN NOU (clasificarea per magazin, VendorService.activityDomain).
// Doar interfață: serverul decide (POST /api/vendors/me/services/products/new { activityDomain }).
//   - handmade / evenimente: magazinul poate participa în marketplace (ca azi);
//   - alt domeniu: magazin exclusiv independent, cu confirmare explicită; celelalte magazine nu sunt afectate.
import { useEffect, useRef, useState } from "react";
import styles from "./NewStoreDomainDialog.module.css";

const NEW_STORE_DOMAINS = [
  {
    value: "HANDMADE_EVENTS",
    title: "Handmade sau evenimente",
    text: "Magazinul poate apărea în marketplace-ul Artfest și, cu Pro sau Business, pe domeniul tău.",
  },
  {
    value: "OTHER",
    title: "Alt domeniu de activitate",
    text: "Magazin online independent, pe domeniul tău. Nu apare în marketplace-ul Artfest; celelalte magazine ale tale rămân neschimbate.",
  },
];

export default function NewStoreDomainDialog({ onConfirm, onClose, accountOther = false }) {
  const [value, setValue] = useState(accountOther ? "OTHER" : "HANDMADE_EVENTS");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const first = useRef(null);

  useEffect(() => {
    first.current?.focus();
    const onKey = (e) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const needsConfirm = value === "OTHER";
  const submit = async (e) => {
    e.preventDefault();
    if (busy || (needsConfirm && !confirmed)) return;
    setBusy(true);
    try {
      await onConfirm(value);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop} onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="new-store-domain-title" onSubmit={submit}>
        <h2 id="new-store-domain-title" className={styles.title}>
          Ce fel de magazin creezi?
        </h2>
        <div className={styles.options} role="radiogroup" aria-labelledby="new-store-domain-title">
          {NEW_STORE_DOMAINS.map((o, i) => {
            // „Alt domeniu” e oprit temporar pentru activări noi (conturile deja „Alt domeniu” îl păstrează)
            const soon = !accountOther && o.value === "OTHER";
            const disabled = (accountOther && o.value === "HANDMADE_EVENTS") || soon;
            return (
              <label key={o.value} className={`${styles.option} ${value === o.value ? styles.checked : ""} ${disabled ? styles.disabled : ""}`}>
                <input
                  ref={i === 0 ? first : undefined}
                  type="radio"
                  name="new-store-domain"
                  value={o.value}
                  checked={value === o.value}
                  disabled={disabled || busy}
                  onChange={() => {
                    setValue(o.value);
                    setConfirmed(false);
                  }}
                />
                <span>
                  <strong>{o.title}</strong>
                  <span className={styles.text}>
                    {soon ? "Disponibil în curând." : disabled ? "Contul tău este înregistrat pentru alt domeniu. Pentru un magazin handmade, contactează echipa Artfest." : o.text}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        {needsConfirm && (
          <label className={styles.confirm}>
            <input type="checkbox" checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)} /> Am înțeles că acest magazin
            nu va apărea în marketplace-ul Artfest (căutări, recomandări, colecții, campanii) și că publicarea pe domeniul propriu cere Pro sau
            Business. Reclasificarea ulterioară o poate face doar echipa Artfest.
          </label>
        )}
        <div className={styles.actions}>
          <button type="button" className={styles.secondary} onClick={onClose} disabled={busy}>
            Renunță
          </button>
          <button type="submit" className={styles.primary} disabled={busy || (needsConfirm && !confirmed)}>
            {busy ? "Se creează…" : "Creează magazinul"}
          </button>
        </div>
      </form>
    </div>
  );
}
