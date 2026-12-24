// src/pages/StoreCustomerDocuments/StoreCustomerDocumentsPage.jsx
//
// Documentele unui client de magazin independent, pe domeniul Artfest: pentru situațiile în care site-ul magazinului
// nu mai este disponibil (ex. magazin trecut pe Basic, domeniu deconectat). Clientul își introduce emailul și primește,
// pentru fiecare magazin în care are cont, un link valabil 60 de minute (#t=..., nu ajunge la server în URL).
// Fără cont Artfest; tokenul se trimite doar în antet. Backend: /api/store-customer-documents.
import { useEffect, useState } from "react";

const BOX = { maxWidth: 640, margin: "0 auto", padding: "32px 16px 56px", display: "grid", gap: 14, font: '16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif' };
const INPUT = { minHeight: 44, padding: "10px 12px", border: "1px solid #d9d4cd", borderRadius: 8, font: "inherit" };
const BUTTON = { minHeight: 44, padding: "0 18px", border: 0, borderRadius: 8, background: "#111827", color: "#fff", font: "inherit", fontWeight: 600, cursor: "pointer" };
const money = (cents) => `${(Number(cents || 0) / 100).toLocaleString("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} lei`;

function readToken() {
  const m = /[#&]t=([a-f0-9]{64})/.exec(window.location.hash || "");
  if (m) window.history.replaceState(null, "", window.location.pathname);
  return m ? m[1] : null;
}

export default function StoreCustomerDocumentsPage() {
  const [token] = useState(readToken);
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [state, setState] = useState({ status: token ? "loading" : "idle", data: null, error: null });

  useEffect(() => {
    if (!token) return;
    fetch("/api/store-customer-documents", { headers: { Accept: "application/json", "X-Documents-Token": token }, credentials: "omit" })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.message || "Linkul nu mai este valabil.");
        setState({ status: "ready", data, error: null });
      })
      .catch((e) => setState({ status: "error", data: null, error: e.message }));
  }, [token]);

  const request = async (e) => {
    e.preventDefault();
    await fetch("/api/store-customer-documents/request", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", body: JSON.stringify({ email }) }).catch(() => {});
    setSent(true);
  };

  const download = async (orderId, inv) => {
    const res = await fetch(`/api/store-customer-documents/orders/${encodeURIComponent(orderId)}/invoices/${encodeURIComponent(inv.id)}/pdf`, { headers: { Accept: "application/pdf", "X-Documents-Token": token }, credentials: "omit" });
    if (!res.ok) return setState((s) => ({ ...s, error: "Factura nu a putut fi descărcată. Cere un link nou dacă a expirat." }));
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = `Factura-${(inv.label || "comanda").replace(/[^A-Za-z0-9_-]+/g, "-")}.pdf`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <main style={BOX}>
      <h1 style={{ margin: 0, fontSize: 26 }}>Comenzile și facturile tale</h1>
      {state.status === "idle" ? (
        <>
          <p style={{ margin: 0 }}>Ai un cont de client pe site-ul unui magazin de pe Artfest care nu mai este disponibil? Introdu adresa de email a contului și îți trimitem un link de acces la comenzi și facturi.</p>
          {sent ? (
            <p role="status" style={{ color: "#1d6b38" }}>Dacă adresa are un cont confirmat, vei primi un email în câteva minute. Linkul este valabil 60 de minute.</p>
          ) : (
            <form onSubmit={request} style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="adresa@exemplu.ro" aria-label="Email" style={{ ...INPUT, flex: "1 1 260px" }} />
              <button type="submit" style={BUTTON}>Trimite linkul</button>
            </form>
          )}
        </>
      ) : null}
      {state.status === "loading" ? <p>Se încarcă…</p> : null}
      {state.error ? <p role="alert" style={{ color: "#a1261b" }}>{state.error}</p> : null}
      {state.status === "ready" ? (
        <>
          {!state.data.orders.length ? <p>Nu există comenzi plasate din acest cont.</p> : null}
          {state.data.orders.map((o) => (
            <section key={o.id} style={{ padding: 14, border: "1px solid #e7e2db", borderRadius: 12, display: "grid", gap: 6 }}>
              <strong>Comanda #{o.orderNumber || o.id}</strong>
              <span style={{ color: "#5b5650", fontSize: 14 }}>
                {new Date(o.createdAt).toLocaleDateString("ro-RO")} · {money(o.totalCents)}
              </span>
              {o.invoices.length ? (
                o.invoices.map((inv) => (
                  <button key={inv.id} type="button" onClick={() => download(o.id, inv)} style={{ ...BUTTON, background: "#fff", color: "#111827", border: "1px solid #d9d4cd", justifySelf: "start" }}>
                    Descarcă factura {inv.label}
                  </button>
                ))
              ) : (
                <span style={{ fontSize: 14, color: "#8a847c" }}>Nicio factură emisă pentru această comandă.</span>
              )}
            </section>
          ))}
        </>
      ) : null}
    </main>
  );
}
