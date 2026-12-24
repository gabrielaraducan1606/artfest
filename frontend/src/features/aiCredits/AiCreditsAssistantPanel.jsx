// src/features/aiCredits/AiCreditsAssistantPanel.jsx
//
// Creditele AI în antetul Asistentului Artfest (sursa unică pentru furnizor: sold, consum, istoric, cumpărare).
//  - bara: suprafață deschisă, lizibilă pe antetul mov: soldul disponibil + „Istoric consum” + „Cumpără credite”;
//  - detaliile (extindere / restrângere): panou suspendat sub bară, cu derulare proprie - conversația și câmpul
//    de mesaj rămân accesibile; grupate: incluse / consumate / rămase, suplimentare, alocare și expirare;
//  - „Cât costă fiecare acțiune”: tarifele efective ale celor 9 acțiuni taxabile (implicitele, dacă serverul nu răspunde).
// Ascuns dacă portofelul nu e activat (backend AI_CREDIT_WALLET_UI) - nu blochează asistentul.
//
// Ascultă:
//  - „ai-credits:needed” (lib/api.js): o acțiune taxabilă refuzată -> mesaj clar + cumpărare directă;
//  - revenirea din Stripe (?aiCredits=success&purchase=...) -> starea plății și soldul actualizat.
// Antetul asistentului se poate trage (pointerdown): panoul oprește propagarea, ca butoanele să funcționeze.

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, History, ShoppingCart, Sparkles } from "lucide-react";
import { api } from "../../lib/api";
import styles from "./AiCreditsPanel.module.css";
import AiCreditPacksDialog from "./AiCreditPacksDialog.jsx";
import { AI_CREDITS_CHANGED_EVENT, AI_CREDITS_NEEDED_EVENT } from "./aiCreditsEvents.js";
import {
  AI_CREDITS_BASE,
  CONSUMPTION_ORDER_NOTE,
  FREE_ASSISTANT_NOTE,
  assistantSummary,
  formatCredits,
  formatDate,
  historyItem,
  priceRows,
  purchaseReturn,
  unavailableText,
} from "./aiCreditsView.js";

const stop = (e) => e.stopPropagation();

function HistoryDialog({ history, onClose }) {
  const closeRef = useRef(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className={styles.overlay} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="ai-history-title">
        <div className={styles.dialogHead}>
          <div>
            <h2 id="ai-history-title" className={styles.dialogTitle}>Istoric consum credite AI</h2>
            <p className={styles.dialogLead}>Acțiuni, alocări, cumpărări, restituiri și rambursări.</p>
          </div>
          <button ref={closeRef} type="button" className={styles.secondary} onClick={onClose}>Închide</button>
        </div>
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
                  <span className={`${styles.amount} ${item.sign === "minus" ? styles.amountMinus : ""}`}>{item.amount}</span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className={styles.dialogLead}>Nu ai folosit încă acțiuni AI cu credite.</p>
        )}
      </div>
    </div>
  );
}

function PriceTable({ prices }) {
  const { rows, source } = priceRows(prices);
  return (
    <details className={styles.prices}>
      <summary>Cât costă fiecare acțiune ({rows.length})</summary>
      <table className={styles.priceTable}>
        <tbody>
          {rows.map((r) => (
            <tr key={r.feature}>
              <th scope="row">{r.label}</th>
              <td>{r.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {source === "default" ? <p className={styles.priceSource}>Tarifele standard; valorile actualizate apar după reîncărcare.</p> : null}
    </details>
  );
}

export default function AiCreditsAssistantPanel({ refreshKey = 0 }) {
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [packsOpen, setPacksOpen] = useState(false);
  const [notice, setNotice] = useState(null); // { tone: "warn" | "ok", text, buy? }
  const rootRef = useRef(null);

  const load = useCallback(async () => {
    try {
      setData(await api(`${AI_CREDITS_BASE}?limit=50`));
    } catch {
      setData(null);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  // închiderea detaliilor: Escape sau clic în afara panoului
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === "Escape" && setOpen(false);
    const onDown = (e) => rootRef.current && !rootRef.current.contains(e.target) && setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  // acțiune refuzată pentru credite / reîmprospătare după o acțiune reușită
  useEffect(() => {
    const onNeeded = (e) => {
      const d = e.detail || {};
      setNotice({ tone: "warn", text: d.message, buy: !d.temporary });
      load();
    };
    const onChanged = () => load();
    window.addEventListener(AI_CREDITS_NEEDED_EVENT, onNeeded);
    window.addEventListener(AI_CREDITS_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener(AI_CREDITS_NEEDED_EVENT, onNeeded);
      window.removeEventListener(AI_CREDITS_CHANGED_EVENT, onChanged);
    };
  }, [load]);

  // revenirea după plată: creditele apar doar după confirmarea Stripe (webhook) -> câteva verificări scurte
  useEffect(() => {
    const ret = purchaseReturn(window.location.search);
    if (!ret) return undefined;
    if (ret.state === "cancelled") {
      setNotice({ tone: "warn", text: "Plata a fost anulată. Nu s-a efectuat nicio plată și nu s-au adăugat credite." });
      return undefined;
    }
    let alive = true;
    let tries = 0;
    setNotice({ tone: "ok", text: "Confirmăm plata…" });
    const check = async () => {
      tries += 1;
      try {
        const r = await api(`${AI_CREDITS_BASE}/purchases/${encodeURIComponent(ret.purchaseId)}`);
        if (!alive) return;
        if (r?.purchase?.creditedAt) {
          setNotice({ tone: "ok", text: `Plata a fost confirmată: ${formatCredits(r.purchase.credits)} adăugate.` });
          load();
          return;
        }
        if (r?.purchase && ["FAILED", "EXPIRED"].includes(r.purchase.status)) {
          setNotice({ tone: "warn", text: "Plata nu a fost finalizată. Nu s-au adăugat credite." });
          return;
        }
      } catch {
        // reîncercăm
      }
      if (alive && tries < 8) setTimeout(check, 2500);
      else if (alive) setNotice({ tone: "warn", text: "Plata se confirmă în câteva minute. Creditele apar automat după confirmare." });
    };
    check();
    return () => {
      alive = false;
    };
  }, [load]);

  if (!data || !data.enabled) return null;
  const summary = assistantSummary(data.wallet);
  const unavailable = unavailableText(data);
  const history = data.history || [];

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <section ref={rootRef} className={styles.panel} aria-label="Credite AI" onPointerDown={stop} onMouseDown={stop} onTouchStart={stop}>
      <div className={styles.bar}>
        <button type="button" className={styles.balance} onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls="ai-credits-details" title={open ? "Ascunde detaliile" : "Arată detaliile"}>
          <Sparkles size={16} aria-hidden="true" className={styles.balanceIcon} />
          <span className={styles.balanceLabel}>Credite AI</span>
          <span className={styles.balanceValue}>{summary ? formatCredits(summary.total) : "-"}</span>
          {open ? <ChevronUp size={16} aria-hidden="true" className={styles.chevron} /> : <ChevronDown size={16} aria-hidden="true" className={styles.chevron} />}
        </button>
        <div className={styles.actions}>
          <button type="button" className={styles.actionButton} onClick={() => setHistoryOpen(true)}>
            <History size={14} aria-hidden="true" /> Istoric consum
          </button>
          <button type="button" className={styles.buyButton} onClick={() => setPacksOpen(true)}>
            <ShoppingCart size={14} aria-hidden="true" /> Cumpără credite
          </button>
        </div>
      </div>

      {notice ? (
        <p className={`${styles.notice} ${notice.tone === "ok" ? styles.noticeOk : ""}`} role="status">
          {notice.text}
          {notice.buy ? (
            <>
              {" "}
              <button type="button" className={styles.noticeLink} onClick={() => setPacksOpen(true)}>Cumpără credite</button>
            </>
          ) : null}
        </p>
      ) : null}

      {open ? (
        <div id="ai-credits-details" className={styles.details} role="region" aria-label="Detaliile creditelor AI">
          <div className={styles.detailsHead}>
            <p className={styles.detailsTitle}>Detaliile creditelor</p>
            <button type="button" className={styles.closeButton} onClick={() => setOpen(false)}>Restrânge</button>
          </div>
          {unavailable ? <p className={styles.info}>{unavailable}</p> : null}
          {summary ? (
            <div className={styles.groups}>
              <dl className={styles.group}>
                <p className={styles.groupTitle}>Luna aceasta</p>
                <div className={styles.row}><dt>Incluse în abonament</dt><dd>{formatCredits(summary.included)}</dd></div>
                <div className={styles.row}><dt>Consumate</dt><dd>{formatCredits(summary.monthlyUsed)}</dd></div>
                <div className={styles.row}><dt>Rămase</dt><dd>{formatCredits(summary.monthlyLeft)}</dd></div>
              </dl>
              <dl className={styles.group}>
                <p className={styles.groupTitle}>Suplimentare</p>
                <div className={styles.row}><dt>Cumpărate</dt><dd>{formatCredits(summary.purchased)}</dd></div>
                <div className={styles.row}><dt>Bonus</dt><dd>{formatCredits(summary.bonus)}</dd></div>
                <div className={styles.row}><dt>Total suplimentare</dt><dd>{formatCredits(summary.extra)}</dd></div>
              </dl>
            </div>
          ) : null}
          <ul className={styles.infoList}>
            {summary?.nextGrant ? <li>Următoarea alocare: {summary.nextGrant} ({formatCredits(summary.included)}).</li> : null}
            {summary?.expiry ? <li>{summary.expiry} Creditele lunare nefolosite nu se reportează.</li> : null}
            <li>Creditele cumpărate și cele bonus nu expiră.</li>
            <li>{CONSUMPTION_ORDER_NOTE}</li>
          </ul>
          <PriceTable prices={data.prices} />
          <p className={styles.free}>{FREE_ASSISTANT_NOTE}</p>
        </div>
      ) : null}

      {historyOpen ? <HistoryDialog history={history} onClose={() => setHistoryOpen(false)} /> : null}
      {packsOpen ? <AiCreditPacksDialog onClose={() => setPacksOpen(false)} onStarted={() => setNotice({ tone: "ok", text: "Te redirecționăm către plata securizată…" })} /> : null}
    </section>
  );
}
