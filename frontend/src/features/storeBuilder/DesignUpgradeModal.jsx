// Basic apasă „Salvează ciorna”: designul NU se trimite la server. Modalul explică ce aduce Pro / Business;
// modificările rămân în editor (și în copia locală din browser) la închidere.

import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.js";
import { designUpgradeView } from "./designUpgradeView.js";
import styles from "./StoreBuilder.module.css";

export default function DesignUpgradeModal({ publishLaunched, keptLocally, onContinue, onSeePlans }) {
  const [data, setData] = useState({ plansResponse: null, subscription: null });
  const dialogRef = useRef(null);
  const continueRef = useRef(onContinue);
  continueRef.current = onContinue;

  // prețurile și oferta: o singură citire la deschidere
  useEffect(() => {
    let alive = true;
    Promise.all([
      api("/api/billing/plans").catch(() => null),
      api("/api/billing/subscription").then((d) => d?.subscription || null).catch(() => null),
    ]).then(([plansResponse, subscription]) => alive && setData({ plansResponse, subscription }));
    dialogRef.current?.focus();
    const onKey = (e) => e.key === "Escape" && continueRef.current();
    window.addEventListener("keydown", onKey);
    return () => {
      alive = false;
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const view = designUpgradeView({ ...data, publishLaunched });

  return (
    <div className={styles.dialogBackdrop} role="presentation" onClick={(e) => e.target === e.currentTarget && onContinue()}>
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="design-upgrade-title"
        tabIndex={-1}
        data-testid="design-upgrade-modal"
      >
        <h2 id="design-upgrade-title" className={styles.upgradeTitle}>Salvează designul cu Pro sau Business</h2>
        <p className={styles.muted}>
          Poți încerca șabloanele, personaliza și previzualiza magazinul gratuit. Salvarea designului personalizat
          necesită un abonament Pro sau Business.
        </p>
        <ul className={styles.upgradeList}>
          {view.benefits.map((b) => <li key={b}>{b}</li>)}
        </ul>
        {view.prices.length ? (
          <p className={styles.upgradePrices} data-testid="design-upgrade-prices">
            {view.prices.map((p) => `${p.name}: ${p.label}`).join(" · ")}
          </p>
        ) : null}
        {view.offer ? (
          <p className={styles.upgradeOffer} data-testid="design-upgrade-offer">
            <strong>Ofertă de lansare:</strong> {view.offer.headline}, {view.offer.after}. {view.offer.conditions}
          </p>
        ) : null}
        <p className={styles.muted}>
          {keptLocally
            ? "Modificările tale rămân aici și sunt păstrate în acest browser timp de 30 de zile: după activarea abonamentului le poți salva fără să refaci designul."
            : "Modificările tale rămân în editor cât timp pagina e deschisă."}
        </p>
        <div className={styles.upgradeActions}>
          <button type="button" className={styles.secondary} onClick={onContinue}>Continuă previzualizarea</button>
          <button type="button" className={styles.primary} onClick={onSeePlans}>Vezi abonamentele</button>
        </div>
      </div>
    </div>
  );
}
