// Costuri nerecuperabile per vânzător (backend: src/routes/vendorCostsRoutes.js).
// mode="admin": toate costurile + decizia asupra responsabilului / renunțare; mode="vendor": doar ale lui + contestare.
// Cât timp evidența nu e activă (migrație neaplicată) panoul nu apare.
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api.js";
import { costLabels } from "./vendorCostLabels.js";

const box = { border: "1px solid #e5e7eb", borderRadius: 12, padding: 16, margin: "24px 0", background: "#fff" };
const cell = { padding: "6px 8px", borderBottom: "1px solid #f3f4f6", textAlign: "left", verticalAlign: "top", fontSize: 14 };
const money = (v, c = "RON") => `${Number(v || 0).toFixed(2)} ${c}`;

export default function VendorCostsPanel({ mode = "vendor" }) {
  const admin = mode === "admin";
  const base = admin ? "/api/admin/vendor-costs" : "/api/vendor/costs";
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await api(base));
      setError("");
    } catch (e) {
      setError(e?.message || "Costurile nu au putut fi încărcate.");
    }
  }, [base]);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (id, path, body) => {
    setBusy(id);
    try {
      await api(`${base}/${id}/${path}`, { method: "POST", body });
      await load();
    } catch (e) {
      setError(e?.message || "Operațiunea nu a reușit.");
    } finally {
      setBusy("");
    }
  };

  if (!data?.enabled) return null;
  const { costs = [], summary = {}, recovery = {} } = data;

  return (
    <section style={box} data-testid="vendor-costs-panel">
      <h2 style={{ margin: "0 0 6px", fontSize: 18 }}>Costuri nerecuperabile</h2>
      <p style={{ margin: "0 0 12px", color: "#4b5563", fontSize: 14 }}>
        Costuri reale care nu se mai recuperează după o rambursare (de exemplu taxa procesatorului de plăți).
        {recovery.enabled
          ? " Costurile suportate de vânzător se compensează din plățile următoare, cel mult până la costul real."
          : " Deocamdată sunt doar înregistrate: nu se reține nicio sumă din plăți."}
      </p>
      <p style={{ margin: "0 0 12px", fontSize: 14 }}>
        Total înregistrat: <strong>{money(summary.recorded)}</strong> · Recuperat: <strong>{money(summary.recovered)}</strong> · De
        recuperat: <strong>{money(summary.owed)}</strong>
        {summary.undeterminedCount ? ` · ${summary.undeterminedCount} cu responsabil nestabilit` : ""}
      </p>
      {error ? <p style={{ color: "#b91c1c" }}>{error}</p> : null}
      {costs.length === 0 ? (
        <p style={{ color: "#6b7280", fontSize: 14 }}>Nu există costuri înregistrate.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={cell}>Comanda</th>
                {admin ? <th style={cell}>Vânzător</th> : null}
                <th style={cell}>Cost</th>
                <th style={cell}>Motiv</th>
                <th style={cell}>Responsabil</th>
                <th style={cell}>Sumă / recuperat</th>
                <th style={cell}>Stare</th>
                <th style={cell}></th>
              </tr>
            </thead>
            <tbody>
              {costs.map((c) => {
                const l = costLabels(c);
                return (
                  <tr key={c.id} data-testid="vendor-cost-row">
                    <td style={cell}>
                      {c.orderNumber || c.orderId}
                      <div style={{ color: "#6b7280", fontSize: 12 }}>{l.channel}</div>
                    </td>
                    {admin ? <td style={cell}>{c.vendorName || c.vendorId}</td> : null}
                    <td style={cell}>
                      {l.kind}
                      <div style={{ color: "#6b7280", fontSize: 12 }}>{l.scope}</div>
                    </td>
                    <td style={cell}>{c.reasonNote || c.reasonCode || "-"}</td>
                    <td style={cell}>{l.party}</td>
                    <td style={cell}>
                      {money(c.amount, c.currency)}
                      <div style={{ color: "#6b7280", fontSize: 12 }}>recuperat {money(c.recovered, c.currency)}</div>
                    </td>
                    <td style={cell}>{l.status}</td>
                    <td style={cell}>
                      {admin ? (
                        <AdminActions cost={c} busy={busy === c.id} onAct={act} />
                      ) : ["RECORDED", "RECOVERABLE", "PARTIALLY_RECOVERED"].includes(c.status) ? (
                        <button type="button" disabled={busy === c.id} onClick={() => act(c.id, "dispute", { note: window.prompt("Motivul contestației:") || "" })}>
                          Contestă
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function AdminActions({ cost, busy, onAct }) {
  const [party, setParty] = useState(cost.responsibleParty);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <select value={party} onChange={(e) => setParty(e.target.value)} disabled={busy} aria-label="Responsabil">
        <option value="UNDETERMINED">Nestabilit</option>
        <option value="VENDOR">Vânzător</option>
        <option value="CUSTOMER">Cumpărător</option>
        <option value="ARTFEST">Artfest</option>
        <option value="PAYMENT_PROVIDER">Procesator plăți</option>
      </select>
      <button type="button" disabled={busy || party === cost.responsibleParty} onClick={() => onAct(cost.id, "responsibility", { responsibleParty: party })}>
        Salvează responsabilul
      </button>
      {cost.recovered === 0 && cost.status !== "WAIVED" ? (
        <button type="button" disabled={busy} onClick={() => onAct(cost.id, "waive", { note: window.prompt("Motivul renunțării:") || "" })}>
          Renunță (suportă Artfest)
        </button>
      ) : null}
      {["DISPUTED", "WAIVED"].includes(cost.status) ? (
        <button type="button" disabled={busy} onClick={() => onAct(cost.id, "resolve", {})}>
          Redeschide
        </button>
      ) : null}
    </div>
  );
}
