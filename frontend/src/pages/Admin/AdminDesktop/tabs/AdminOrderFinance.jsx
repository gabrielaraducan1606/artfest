// Situația plății cu cardul, în Admin → Comenzi: secțiunea din detaliile comenzii și lista plăților
// neprelucrate. Doar afișare; rambursarea pornește din butonul existent „Rambursează plata”.
import { useEffect, useState } from "react";
import { api } from "../../../../lib/api.js";
import { errorText } from "./useOrderFinance.js";
import styles from "../AdminDesktop.module.css";

const OPERATION_LABELS = {
  STARTED: "Rambursare în curs",
  RECOVERING: "Se recuperează suma de la vânzător",
  REFUNDING: "Se rambursează clientul",
  PENDING: "Rambursare în așteptare la Stripe",
  BLOCKED: "Rambursare blocată",
  SUCCEEDED: "Rambursare finalizată",
  FAILED: "Rambursare neefectuată",
  CANCELLED: "Înlocuită de altă rambursare",
};

const SOURCE_LABELS = {
  ADMIN: "Admin",
  CUSTOMER: "anularea clientului",
  WEBHOOK: "automat, plată pe comandă anulată",
  STRIPE_DASHBOARD: "Stripe Dashboard",
};

const RUNNING = ["STARTED", "RECOVERING", "REFUNDING"];

const money = (cents, currency) => (cents == null ? "necunoscut" : `${(cents / 100).toFixed(2)} ${currency}`);

function Field({ label, children }) {
  return (
    <div className={styles.drawerField}>
      <span>{label}</span>
      <span>{children}</span>
    </div>
  );
}

export function OrderFinanceSection({ finance }) {
  const { data, error, loading, reload } = finance;
  const currency = data?.currency || "RON";
  const operation = data?.operation;

  return (
    <section className={styles.drawerSection} aria-live="polite">
      <h4>Plata cu cardul (Stripe)</h4>

      {loading && !data && <p className={styles.subtle}>Se verifică plata în Stripe...</p>}
      {error && <p className={styles.actionError}>{error}</p>}
      {data && !data.paid && <p className={styles.subtle}>Comanda nu are o plată cu cardul confirmată.</p>}

      {data?.storno?.required && (
        <p className={styles.actionError}>
          <strong>Necesită storno:</strong> {data.storno.invoices.join(", ")}. Factura nu se stornează automat.
        </p>
      )}

      {data?.available && (
        <>
          <Field label="Plătit de client">{money(data.paidCents, currency)}</Field>
          <Field label="Transferat vânzătorilor">{money(data.transferredCents, currency)}</Field>
          {data.transfers.length > 1 &&
            data.transfers.map((t) => (
              <Field key={t.id} label={`– ${t.vendor}`}>
                {money(t.amountCents, currency)}
                {t.recoveredCents > 0 && ` (recuperat ${money(t.recoveredCents, currency)})`}
              </Field>
            ))}
          <Field label="Recuperat de la vânzători">{money(data.recoveredCents, currency)}</Field>
          <Field label="Rambursat clientului">{money(data.refundedCents, currency)}</Field>
          {data.refundPendingCents > 0 && <Field label="Rambursare în așteptare">{money(data.refundPendingCents, currency)}</Field>}
          {data.refundFailedCents > 0 && <Field label="Rambursare eșuată">{money(data.refundFailedCents, currency)}</Field>}
          <Field label="Rămas de rambursat">
            <strong>{money(data.remainingCents, currency)}</strong>
          </Field>
        </>
      )}

      {operation && (
        <Field label="Starea rambursării">
          {OPERATION_LABELS[operation.status] || operation.status}
          {operation.scope === "PARTIAL" && " (parțială)"}
          {` · ${SOURCE_LABELS[operation.source] || operation.source}`}
        </Field>
      )}
      {operation?.reason && <p className={styles.actionError}>{operation.reason}</p>}
      {data?.blockReason && data.blockReason !== operation?.reason && (
        <p className={styles.actionError}>
          <strong>Rambursarea nu poate porni acum:</strong> {data.blockReason}
        </p>
      )}

      {(data || error) && (
        <button type="button" className={styles.adminActionBtn} onClick={reload} disabled={loading}>
          {loading ? "Se verifică..." : RUNNING.includes(operation?.status) ? "Verifică din nou starea" : "Reîncarcă din Stripe"}
        </button>
      )}
    </section>
  );
}

/** Comenzi plătite a căror procesare financiară nu s-a încheiat. Ascuns când nu există niciuna. */
export function OrderFinanceIssues({ onOpenOrder }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    api("/api/admin/orders/finance-issues")
      .then((data) => active && setResult(data))
      .catch((e) => active && setError(errorText(e)));
    return () => {
      active = false;
    };
  }, []);

  if (error) return <p className={styles.actionError}>{error}</p>;
  if (!result?.issues?.length) return null;

  return (
    <details className={styles.drawerSection}>
      <summary>
        <strong>Plăți neprelucrate ({result.issues.length})</strong>
      </summary>
      <p className={styles.subtle}>
        Comenzi plătite cu cardul fără transfer înregistrat către vânzător sau cu rambursare nefinalizată. Nimic nu se reia
        automat: deschide comanda pentru sumele reale din Stripe.
      </p>
      <div className={styles.tableWrapper}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Comandă</th>
              <th>Plătită la</th>
              <th>Total</th>
              <th>Motiv</th>
              <th>Vânzători</th>
            </tr>
          </thead>
          <tbody>
            {result.issues.map((issue) => (
              <tr key={issue.orderId}>
                <td>
                  <button type="button" className={styles.adminActionBtn} onClick={() => onOpenOrder({ id: issue.orderId })}>
                    {issue.orderNumber || issue.orderId}
                  </button>
                </td>
                <td>{issue.paidAt ? new Date(issue.paidAt).toLocaleString("ro-RO") : "—"}</td>
                <td>
                  {Number(issue.total).toFixed(2)} {issue.currency}
                </td>
                <td>{issue.reason}</td>
                <td>{issue.vendors.map((v) => (v.stripeReady ? v.name : `${v.name} (Stripe inactiv)`)).join(", ") || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {result.truncated && <p className={styles.subtle}>Sunt verificate doar cele mai recente 1000 de comenzi plătite cu cardul.</p>}
    </details>
  );
}
