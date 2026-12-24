// Rambursuri încasate prin contul Sameday al Artfest + decontări (backend: src/routes/codSettlementRoutes.js).
// mode="admin": toate + sincronizare / decont (ciornă, aprobare, plată înregistrată manual, anulare);
// mode="vendor": doar ale lui, doar citire. Cât timp mecanismul e oprit (COD_SETTLEMENT_ENABLED) panoul nu apare.
// Importul borderourilor Sameday și confirmarea bancară au doar API (formatul raportului încă neconfirmat).
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api.js";

const box = { border: "1px solid #e5e7eb", borderRadius: 12, padding: 16, margin: "24px 0", background: "#fff" };
const cell = { padding: "6px 8px", borderBottom: "1px solid #f3f4f6", textAlign: "left", verticalAlign: "top", fontSize: 14 };
const money = (v, c = "RON") => (v == null ? "-" : `${Number(v).toFixed(2)} ${c}`);

export const COD_STATUS_LABELS = {
  EXPECTED: "Estimat (neîncasat)",
  REPORTED: "În raportul Sameday, încasare neconfirmată",
  AVAILABLE: "Încasat, disponibil pentru decontare",
  MISMATCH: "Diferență, în verificare",
  SETTLED: "Decontat",
  CANCELLED: "AWB anulat",
  NOT_COLLECTED: "Neîncasat (refuzat / returnat)",
};
export const SETTLEMENT_STATUS_LABELS = { DRAFT: "Ciornă", APPROVED: "Aprobat", PAID: "Plătit", CANCELLED: "Anulat" };
const CHANNEL = { MARKETPLACE: "Marketplace", OWN_STORE: "Domeniu propriu", MANUAL: "Manual" };

export default function CodSettlementsPanel({ mode = "vendor" }) {
  const admin = mode === "admin";
  const base = admin ? "/api/admin/cod-settlements" : "/api/vendor/cod-settlements";
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api(base));
      setError("");
    } catch (e) {
      setError(e?.message || "Rambursurile nu au putut fi încărcate.");
    }
  }, [base]);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (path, body) => {
    setBusy(true);
    try {
      await api(`${base}/${path}`, { method: "POST", body });
      await load();
    } catch (e) {
      setError(e?.message || "Operațiunea nu a reușit.");
    } finally {
      setBusy(false);
    }
  };

  if (!data?.enabled) return null;
  const s = data.summary || {};
  const vendorIds = admin ? [...new Set(data.collections.filter((c) => c.status === "AVAILABLE" && !c.settlementId).map((c) => c.vendorId))] : [];

  return (
    <section style={box} aria-labelledby="cod-settlements-title">
      <h2 id="cod-settlements-title" style={{ marginTop: 0 }}>Rambursuri Sameday și decontări</h2>
      <p style={{ color: "#4b5563", fontSize: 14 }}>
        Un ramburs devine disponibil pentru decontare doar după ce apare în raportul Sameday și Artfest confirmă încasarea în cont.
        Transportul plătit de client rămâne la Artfest, care plătește factura curierului. Comisionul se facturează separat, lunar.
      </p>
      {error && <p role="alert" style={{ color: "#b91c1c" }}>{error}</p>}
      <ul style={{ display: "flex", gap: 24, flexWrap: "wrap", listStyle: "none", padding: 0 }}>
        <li>Estimat: <strong>{money(s.estimated)}</strong></li>
        <li>Încasat confirmat: <strong>{money(s.collected)}</strong></li>
        <li>Disponibil pentru decontare: <strong>{money(s.available)}</strong></li>
        <li>Decontat: <strong>{money(s.settled)}</strong></li>
        {s.mismatchCount > 0 && <li>În verificare: <strong>{s.mismatchCount}</strong></li>}
      </ul>
      {admin && (
        <p style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" disabled={busy} onClick={() => act("sync")}>Actualizează din AWB-uri</button>
          {vendorIds.map((id) => (
            <button key={id} type="button" disabled={busy} onClick={() => act("settlements", { vendorId: id })}>Decont nou: {id}</button>
          ))}
        </p>
      )}
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              {["AWB", "Canal", "Status", "Ramburs", "Produse", "Transport client", "Cost Sameday", "Comision (info)", "De decontat"].map((h) => (
                <th key={h} style={cell}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.collections.map((c) => (
              <tr key={c.id}>
                <td style={cell}>{c.awbNumber || "-"}</td>
                <td style={cell}>{CHANNEL[c.salesChannel] || c.salesChannel || "-"}</td>
                <td style={cell}>{COD_STATUS_LABELS[c.status] || c.status}</td>
                <td style={cell}>{money(c.reported ?? c.expected, c.currency)}</td>
                <td style={cell}>{money(c.products, c.currency)}</td>
                <td style={cell}>{money(c.customerShipping, c.currency)}</td>
                <td style={cell}>{money(c.carrierCost, c.currency)}</td>
                <td style={cell}>{money(c.commission, c.currency)}</td>
                <td style={cell}>{money(c.vendorPayable, c.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.settlements.length > 0 && (
        <>
          <h3>Deconturi</h3>
          <ul style={{ paddingLeft: 18 }}>
            {data.settlements.map((d) => (
              <li key={d.id} style={{ marginBottom: 6 }}>
                {SETTLEMENT_STATUS_LABELS[d.status] || d.status} · {d.itemCount} rambursuri · de plătit {money(d.payable, d.currency)}
                {d.paidReference ? ` · plată ${d.paidReference}` : ""}
                {admin && d.status === "DRAFT" && (
                  <button type="button" disabled={busy} style={{ marginLeft: 8 }} onClick={() => act(`settlements/${d.id}/approve`)}>Aprobă</button>
                )}
                {admin && d.status === "APPROVED" && (
                  <button
                    type="button"
                    disabled={busy}
                    style={{ marginLeft: 8 }}
                    onClick={() => {
                      const paidReference = window.prompt("Referința ordinului de plată efectuat:");
                      if (paidReference) act(`settlements/${d.id}/paid`, { paidReference });
                    }}
                  >
                    Marchează plătit
                  </button>
                )}
                {admin && ["DRAFT", "APPROVED"].includes(d.status) && (
                  <button type="button" disabled={busy} style={{ marginLeft: 8 }} onClick={() => act(`settlements/${d.id}/cancel`)}>Anulează</button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
