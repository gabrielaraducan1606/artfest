// Setări -> Facturare: programul de facturare al furnizorului (backend: src/routes/vendorInvoicingRoutes.js).
// Toate planurile: încărcarea facturilor emise în alt program. Pro / Business: conectarea Oblio (emitere manuală).
// Cheia API Oblio se trimite o singură dată, la conectare; nu se mai afișează niciodată.
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api.js";

const box = { border: "1px solid #e5e7eb", borderRadius: 12, padding: 16, margin: "24px 0", background: "#fff" };
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", margin: "8px 0" };

export default function InvoicingSettings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [busy, setBusy] = useState(false);
  const [creds, setCreds] = useState({ email: "", secret: "" });
  const [companies, setCompanies] = useState(null);
  const [series, setSeries] = useState(null);
  const [choice, setChoice] = useState({ cif: "", seriesName: "" });

  const load = useCallback(async () => {
    try {
      setData(await api("/api/vendor/invoicing/settings"));
      setError("");
    } catch (e) {
      setError(e?.status === 503 ? "" : e?.message || "Setările de facturare nu au putut fi încărcate.");
      if (e?.status === 503) setData({ unavailable: true });
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const run = async (fn, ok) => {
    setBusy(true);
    setError("");
    setInfo("");
    try {
      await fn();
      if (ok) setInfo(ok);
      await load();
    } catch (e) {
      setError(e?.message || "Operațiunea nu a reușit.");
    } finally {
      setBusy(false);
    }
  };

  if (!data) return null;
  if (data.unavailable) return null; // migrația încă neaplicată: secțiunea nu apare
  const s = data.settings;
  const paid = data.rights?.canUseIntegrations;

  const chooseProvider = (provider) => run(() => api("/api/vendor/invoicing/provider", { method: "PUT", body: { provider } }), "Programul de facturare a fost salvat.");
  const connect = () =>
    run(async () => {
      const res = await api("/api/vendor/invoicing/oblio/connect", { method: "POST", body: creds });
      setCreds({ email: "", secret: "" });
      setCompanies(res.companies || []);
    }, "Contul Oblio a fost conectat. Alege firma și seria de facturi.");
  const verify = () =>
    run(async () => {
      const res = await api("/api/vendor/invoicing/oblio/verify", { method: "POST" });
      if (res.companies) setCompanies(res.companies);
      if (res.error) throw new Error(res.error.message);
    }, "Conexiunea Oblio funcționează.");
  const loadSeries = (cif) =>
    run(async () => {
      setChoice({ cif, seriesName: "" });
      setSeries((await api(`/api/vendor/invoicing/oblio/series?cif=${encodeURIComponent(cif)}`)).series || []);
    });
  const saveCompany = () => run(() => api("/api/vendor/invoicing/oblio/company", { method: "PUT", body: choice }), "Firma și seria au fost salvate.");
  const disconnect = () => run(() => api("/api/vendor/invoicing/disconnect", { method: "POST" }), "Contul a fost deconectat. Facturile existente rămân disponibile.");

  return (
    <section style={box} aria-labelledby="invoicing-settings-title">
      <h2 id="invoicing-settings-title" style={{ marginTop: 0 }}>Programul de facturare</h2>
      <p style={{ color: "#4b5563", fontSize: 14 }}>
        Emite facturile clienților în programul tău. Poți încărca oricând factura PDF la comandă, iar clientul o poate descărca.
        Conectarea directă a programului este disponibilă pentru abonamentele Pro și Business. Facturile nu se emit automat.
      </p>
      {error && <p role="alert" style={{ color: "#b91c1c" }}>{error}</p>}
      {info && <p role="status" style={{ color: "#047857" }}>{info}</p>}

      <fieldset style={{ border: 0, padding: 0 }} disabled={busy}>
        <legend style={{ fontWeight: 600 }}>Ce program folosești?</legend>
        {data.providers.map((p) => {
          const locked = !p.implemented || (p.requiresPaidPlan && !paid);
          return (
            <label key={p.code} style={{ display: "block", margin: "6px 0", color: locked ? "#9ca3af" : undefined }}>
              <input type="radio" name="invoicing-provider" checked={s.provider === p.code} disabled={locked} onChange={() => chooseProvider(p.code)} /> {p.label}
              {!p.implemented && " (în pregătire)"}
              {p.implemented && p.requiresPaidPlan && !paid && " (Pro / Business)"}
            </label>
          );
        })}
      </fieldset>

      {s.provider === "OBLIO" && paid && (
        <div style={{ marginTop: 16 }}>
          <h3 style={{ marginBottom: 4 }}>Contul Oblio</h3>
          {s.connected ? (
            <>
              <p style={{ margin: "4px 0" }}>
                Conectat: <strong>{s.account}</strong>
                {s.company ? ` · ${s.company.name} (${s.company.cif}) · seria ${s.seriesName}` : " · alege firma și seria"}
              </p>
              {s.lastError && <p style={{ color: "#b45309" }}>Ultima verificare: {s.lastError}</p>}
              <div style={row}>
                <button type="button" disabled={busy} onClick={verify}>Verifică conexiunea</button>
                <button type="button" disabled={busy} onClick={disconnect}>Deconectează</button>
              </div>
              {companies?.length > 0 && (
                <div style={row}>
                  <label>
                    Firma{" "}
                    <select value={choice.cif} onChange={(e) => loadSeries(e.target.value)} disabled={busy}>
                      <option value="">Alege</option>
                      {companies.map((c) => (
                        <option key={c.cif} value={c.cif}>{c.name} ({c.cif})</option>
                      ))}
                    </select>
                  </label>
                  {series && (
                    <label>
                      Seria{" "}
                      <select value={choice.seriesName} onChange={(e) => setChoice((c) => ({ ...c, seriesName: e.target.value }))} disabled={busy}>
                        <option value="">Alege</option>
                        {series.map((x) => (
                          <option key={x.name} value={x.name}>{x.name}</option>
                        ))}
                      </select>
                    </label>
                  )}
                  <button type="button" disabled={busy || !choice.cif || !choice.seriesName} onClick={saveCompany}>Salvează</button>
                </div>
              )}
              {!companies && (
                <button type="button" disabled={busy} onClick={verify}>Alege firma și seria</button>
              )}
            </>
          ) : (
            <div style={row}>
              <label>
                Email cont Oblio{" "}
                <input type="email" autoComplete="off" value={creds.email} onChange={(e) => setCreds((c) => ({ ...c, email: e.target.value }))} />
              </label>
              <label>
                Cheie API (Setări → Date cont){" "}
                <input type="password" autoComplete="new-password" value={creds.secret} onChange={(e) => setCreds((c) => ({ ...c, secret: e.target.value }))} />
              </label>
              <button type="button" disabled={busy || !creds.email || !creds.secret} onClick={connect}>Conectează</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
