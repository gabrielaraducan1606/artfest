// src/features/aiCredits/AiCreditsCard.jsx
//
// Dashboard furnizor: „Creditele tale AI” (#credite-ai). Sold total (niciodată negativ), credite lunare
// rămase, cumpărate, bonus, data următoarei alocări, istoricul consumului, „Adaugă credite AI” și mențiunea
// că asistentul pentru întrebări e gratuit. Ascunsă când portofelul nu e activat (backend: { enabled: false }).

import { useCallback, useEffect, useState } from "react";
import { Sparkles } from "lucide-react";
import { api } from "../../lib/api";
import styles from "./AiCredits.module.css";
import AiCreditPacksDialog from "./AiCreditPacksDialog.jsx";
import {
  AI_CREDITS_BASE,
  FREE_ASSISTANT_NOTE,
  formatCredits,
  formatDate,
  historyItem,
  nextGrantText,
  unavailableText,
  walletRows,
} from "./aiCreditsView.js";

export default function AiCreditsCard() {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [packsOpen, setPacksOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api(AI_CREDITS_BASE));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // linkul „detalii” din asistent (#credite-ai) aduce secțiunea în ecran
  useEffect(() => {
    if (data?.enabled && window.location.hash === "#credite-ai") {
      document.getElementById("credite-ai")?.scrollIntoView({ block: "start" });
    }
  }, [data]);

  if (failed || !data || !data.enabled) return null; // secțiunea nu blochează dashboardul

  const wallet = data.wallet;
  const history = data.history || [];
  const unavailable = unavailableText(data);

  return (
    <section id="credite-ai" className={styles.card} aria-labelledby="ai-credits-title">
      <div className={styles.head}>
        <div>
          <p className={styles.eyebrow}>
            <Sparkles size={13} aria-hidden="true" /> Asistent AI
          </p>
          <h2 id="ai-credits-title" className={styles.title}>Creditele tale AI</h2>
          <p className={styles.muted}>Creditele se folosesc pentru acțiunile AI: analiza fotografiilor, completarea produselor, calculul costurilor și altele.</p>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.primary} onClick={() => setPacksOpen(true)}>
            Adaugă credite AI
          </button>
        </div>
      </div>

      {unavailable ? <p className={styles.note}>{unavailable}</p> : null}

      {wallet ? (
        <>
          <div className={styles.total}>
            <p className={styles.totalValue}>{formatCredits(wallet.available)}</p>
            <p className={styles.totalLabel}>Sold total disponibil</p>
          </div>
          <ul className={styles.buckets}>
            {walletRows(wallet).map((r) => (
              <li key={r.key} className={styles.bucket}>
                <span className={styles.bucketLabel}>{r.label}</span>
                <span className={styles.bucketValue}>{formatCredits(r.value)}</span>
                <span className={styles.bucketHint}>{r.hint}</span>
              </li>
            ))}
          </ul>
          <p className={styles.muted}>
            <strong>Următoarea alocare:</strong> {nextGrantText(wallet)}
          </p>
        </>
      ) : null}

      <p className={`${styles.note} ${styles.free}`}>{FREE_ASSISTANT_NOTE} Funcțiile manuale rămân disponibile oricând.</p>

      {wallet ? (
        <details className={styles.details} open={history.length > 0 && history.length <= 5}>
          <summary>Istoricul creditelor ({history.length})</summary>
          {history.length ? (
            <ul className={styles.history}>
              {history.map((h) => {
                const item = historyItem(h);
                return (
                  <li key={h.id} className={styles.historyItem}>
                    <span className={styles.historyTitle}>
                      <span>{item.title}</span>
                      <span className={styles.historyDate}>{formatDate(h.at, true)}</span>
                    </span>
                    <span className={styles.amount}>{item.amount}</span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className={styles.muted}>Nu ai folosit încă acțiuni AI cu credite.</p>
          )}
        </details>
      ) : null}

      {packsOpen ? <AiCreditPacksDialog onClose={() => setPacksOpen(false)} /> : null}
    </section>
  );
}
