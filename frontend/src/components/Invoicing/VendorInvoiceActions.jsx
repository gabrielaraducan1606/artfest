// Acțiunile facturii unei comenzi, comune editorului din fereastra modală și din pagina comenzii:
//  - încărcarea facturii emise în alt program (PDF + serie, număr, dată, total) - toate planurile;
//  - emiterea manuală prin Oblio din ciorna salvată (dacă e conectat; Pro / Business);
//  - starea emiterii / e-Factura și descărcarea documentului.
// Backend: POST /api/vendor/orders/:id/invoice/{external,oblio/issue,oblio/status}, GET .../invoice/document.
import { useEffect, useState } from "react";
import { api, apiHref } from "../../lib/api.js";

const box = { borderTop: "1px solid #e5e7eb", marginTop: 16, paddingTop: 12 };
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", margin: "8px 0" };

const ISSUE_TEXT = {
  ISSUING: "Emiterea prin Oblio este în curs.",
  UNCERTAIN: "Nu știm sigur dacă factura a fost emisă în Oblio. Reîncearcă: Oblio nu creează o a doua factură pentru aceeași cerere.",
  NOT_SENT: "Factura nu a fost emisă în Oblio.",
  NEEDS_REVIEW: "Factura a fost emisă în Oblio, dar nu a putut fi salvată. Contactează echipa Artfest.",
};
const EFACTURA_TEXT = { "-1": "netrimisă în SPV", 0: "în procesare la SPV", 1: "trimisă în SPV", 2: "erori la trimiterea în SPV" };

export default function VendorInvoiceActions({ orderId, invoice, onChanged }) {
  const [settings, setSettings] = useState(null);
  const [form, setForm] = useState({ series: "", number: "", issueDate: new Date().toISOString().slice(0, 10), total: "" });
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState({ error: "", info: "" });

  useEffect(() => {
    let alive = true;
    api("/api/vendor/invoicing/settings")
      .then((res) => alive && setSettings(res))
      .catch(() => alive && setSettings(null));
    return () => {
      alive = false;
    };
  }, []);

  const issued = Boolean(invoice?.issued);
  const oblioReady = settings?.rights?.canUseIntegrations && settings?.settings?.provider === "OBLIO" && settings?.settings?.connected && settings?.settings?.seriesName;
  const issueState = invoice?.issueState || null;

  const run = async (fn, ok) => {
    setBusy(true);
    setMsg({ error: "", info: "" });
    try {
      const res = await fn();
      setMsg({ error: "", info: ok(res) });
      onChanged?.();
    } catch (e) {
      setMsg({ error: e?.message || "Operațiunea nu a reușit.", info: "" });
    } finally {
      setBusy(false);
    }
  };

  const upload = () =>
    run(async () => {
      const body = new FormData();
      body.append("file", file);
      for (const [k, v] of Object.entries(form)) body.append(k, v);
      return api(`/api/vendor/orders/${orderId}/invoice/external`, { method: "POST", body });
    }, () => "Factura a fost încărcată. Clientul o poate descărca.");
  const issueOblio = () =>
    run(async () => {
      const res = await api(`/api/vendor/orders/${orderId}/invoice/oblio/issue`, { method: "POST" });
      if (res?.status && res.status !== "ISSUED") throw new Error(res.message || ISSUE_TEXT[res.status] || "Factura nu a fost emisă.");
      return res;
    }, (res) => `Factura ${res.series} ${res.number} a fost emisă în Oblio.`);
  const checkStatus = () =>
    run(() => api(`/api/vendor/orders/${orderId}/invoice/oblio/status`, { method: "POST" }), (res) =>
      res.unavailable ? `Oblio nu răspunde. Ultima stare cunoscută: ${EFACTURA_TEXT[res.efactura?.code] || "necunoscută"}.` : `e-Factura: ${EFACTURA_TEXT[res.efactura?.code] || "fără informații"}.`
    );

  return (
    <div style={box}>
      {msg.error && <p role="alert" style={{ color: "#b91c1c" }}>{msg.error}</p>}
      {msg.info && <p role="status" style={{ color: "#047857" }}>{msg.info}</p>}
      {issueState && ISSUE_TEXT[issueState] && !issued && <p role="status" style={{ color: "#b45309" }}>{ISSUE_TEXT[issueState]}</p>}

      {issued ? (
        <div style={row}>
          <a href={apiHref(`/api/vendor/orders/${orderId}/invoice/document`)} target="_blank" rel="noreferrer">Descarcă factura</a>
          {invoice?.provider === "OBLIO" && (
            <button type="button" disabled={busy} onClick={checkStatus}>Verifică starea în Oblio</button>
          )}
          {invoice?.efactura && <span>e-Factura: {EFACTURA_TEXT[invoice.efactura.code] || invoice.efactura.text}</span>}
        </div>
      ) : (
        <>
          {oblioReady && (
            <div style={row}>
              <button type="button" disabled={busy || !invoice || issueState === "ISSUING" || issueState === "NEEDS_REVIEW"} onClick={issueOblio}>
                {issueState === "UNCERTAIN" ? "Reîncearcă emiterea în Oblio" : "Emite în Oblio (din ciorna salvată)"}
              </button>
            </div>
          )}
          <details>
            <summary>Ai emis factura în alt program? Încarc-o aici</summary>
            <div style={row}>
              <label>Seria <input value={form.series} onChange={(e) => setForm((f) => ({ ...f, series: e.target.value }))} /></label>
              <label>Numărul <input value={form.number} onChange={(e) => setForm((f) => ({ ...f, number: e.target.value }))} /></label>
              <label>Data <input type="date" value={form.issueDate} onChange={(e) => setForm((f) => ({ ...f, issueDate: e.target.value }))} /></label>
              <label>Total (lei) <input inputMode="decimal" value={form.total} onChange={(e) => setForm((f) => ({ ...f, total: e.target.value }))} /></label>
              <label>Factura PDF (max. 10 MB) <input type="file" accept="application/pdf" onChange={(e) => setFile(e.target.files?.[0] || null)} /></label>
              <button type="button" disabled={busy || !file || !form.number || !form.issueDate || !form.total} onClick={upload}>Încarcă factura</button>
            </div>
            <p style={{ fontSize: 13, color: "#6b7280" }}>După încărcare factura nu mai poate fi înlocuită. Pentru corecții emite storno în programul tău.</p>
          </details>
        </>
      )}
    </div>
  );
}
