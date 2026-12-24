// Facturi de comision cu emitere incertă (backend: GET /api/admin/billing/commission-invoices/review,
// POST /api/admin/billing/commission-invoices/:id/resolve). Adminul verifică în SmartBill și alege:
//  - „Factura NU există în SmartBill” -> emiterea se poate relua;
//  - „Factura există” -> seria, numărul, CUI-ul / numele clientului și textul din Observații (referința),
//    verificate de server (emitent, total, serie, unicitate, beneficiar, perioadă) înainte de asociere.
// Panoul nu apare dacă nu există emiteri de verificat.
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api.js";

const box = { border: "1px solid #f59e0b", borderRadius: 12, padding: 16, margin: "24px 0", background: "#fffbeb" };
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", margin: "8px 0" };
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "-");

const ERRORS = {
  smartbill_invoice_not_found: "Factura indicată nu există în SmartBill (contul Artfest).",
  smartbill_total_mismatch: "Totalul facturii din SmartBill diferă de cel așteptat.",
  smartbill_series_mismatch: "Seria nu este cea a facturilor de comision.",
  smartbill_invoice_already_linked: "Această factură SmartBill este deja asociată altei înregistrări.",
  client_vat_code_mismatch: "CUI-ul clientului nu corespunde furnizorului.",
  client_name_mismatch: "Numele clientului nu corespunde furnizorului.",
  reference_mismatch: "Textul din Observații nu conține referința acestei emiteri.",
  period_confirmation_required: "Confirmă perioada facturată.",
  smartbill_unavailable: "SmartBill nu răspunde. Nu s-a modificat nimic; încearcă mai târziu.",
  entries_changed: "Comisioanele perioadei s-au schimbat; asocierea nu e sigură.",
};
const STATE = { ISSUING: "În curs", NOT_SENT: "Netrimisă (se poate relua)", NEEDS_REVIEW: "De verificat" };

function ReviewItem({ item, onDone }) {
  const [f, setF] = useState({ series: item.expected?.series || "", number: "", clientVatCode: "", clientName: "", reference: "", periodConfirmed: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (body) => {
    setBusy(true);
    setError("");
    try {
      await api(`/api/admin/billing/commission-invoices/${item.id}/resolve`, { method: "POST", body });
      onDone();
    } catch (e) {
      setError(ERRORS[e?.data?.error || e?.error || e?.message] || e?.message || "Operațiunea nu a reușit.");
    } finally {
      setBusy(false);
    }
  };
  const needsVat = Boolean(item.expected?.clientVatCode);
  return (
    <li style={{ marginBottom: 16 }}>
      <strong>{item.vendor?.displayName || item.vendor?.id}</strong> · {day(item.periodFrom)} - {day(new Date(new Date(item.periodTo).getTime() - 1))} ·{" "}
      {Number(item.totalGross).toFixed(2)} {item.currency} · {STATE[item.state] || item.state}
      {item.lastError && <div style={{ color: "#92400e", fontSize: 13 }}>{item.lastError}</div>}
      {item.state === "NEEDS_REVIEW" && (
        <>
          {error && <p role="alert" style={{ color: "#b91c1c" }}>{error}</p>}
          <div style={row}>
            <button type="button" disabled={busy} onClick={() => send({ outcome: "not_issued" })}>Factura NU există în SmartBill</button>
          </div>
          <div style={row}>
            <label>Seria <input value={f.series} onChange={(e) => setF({ ...f, series: e.target.value })} size={6} /></label>
            <label>Numărul <input value={f.number} onChange={(e) => setF({ ...f, number: e.target.value })} size={8} /></label>
            {needsVat ? (
              <label>CUI client (de pe factură) <input value={f.clientVatCode} onChange={(e) => setF({ ...f, clientVatCode: e.target.value })} /></label>
            ) : (
              <label>Nume client (de pe factură) <input value={f.clientName} onChange={(e) => setF({ ...f, clientName: e.target.value })} /></label>
            )}
            {item.hasReference ? (
              <label>Textul din Observații <input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} size={40} /></label>
            ) : (
              <label>
                <input type="checkbox" checked={f.periodConfirmed} onChange={(e) => setF({ ...f, periodConfirmed: e.target.checked })} /> Am verificat perioada facturată
              </label>
            )}
            <button
              type="button"
              disabled={busy || !f.series || !f.number || !(needsVat ? f.clientVatCode : f.clientName) || !(item.hasReference ? f.reference : f.periodConfirmed)}
              onClick={() => send({ outcome: "issued", ...f })}
            >
              Asociază factura existentă
            </button>
          </div>
        </>
      )}
    </li>
  );
}

export default function CommissionReviewPanel() {
  const [items, setItems] = useState([]);
  const load = useCallback(async () => {
    try {
      setItems((await api("/api/admin/billing/commission-invoices/review")).items || []);
    } catch {
      setItems([]);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!items.length) return null;
  return (
    <section style={box} aria-labelledby="commission-review-title">
      <h2 id="commission-review-title" style={{ marginTop: 0 }}>Facturi de comision de verificat</h2>
      <p style={{ fontSize: 14 }}>
        Pentru aceste emiteri nu știm sigur dacă factura există în SmartBill. Nu se emite nimic nou până nu alegi o variantă.
      </p>
      <ul style={{ paddingLeft: 18 }}>
        {items.map((item) => (
          <ReviewItem key={item.id} item={item} onDone={load} />
        ))}
      </ul>
    </section>
  );
}
