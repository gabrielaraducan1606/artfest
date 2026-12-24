// Editorul de produs din Admin: produsul, fotografiile și solicitarea furnizorului („Cere ajutorul Admin”),
// deasupra configurației. Marcarea ca rezolvată folosește mecanismul existent
// (PATCH /api/admin/products/:id/review-request/resolve) - fără un sistem nou de solicitări.
import { useState } from "react";

import { api } from "../../../../lib/api";

const box = { display: "grid", gap: 10, padding: 14, border: "1px solid #e5e7eb", borderRadius: 12, background: "#f9fafb" };
const thumbs = { display: "flex", gap: 8, flexWrap: "wrap" };
const thumb = { width: 84, height: 84, objectFit: "cover", borderRadius: 8, border: "1px solid #e5e7eb", background: "#fff" };
const note = { margin: 0, whiteSpace: "pre-wrap", padding: 10, borderRadius: 8, background: "#fff", border: "1px solid #e5e7eb" };
const btn = { padding: "8px 12px", borderRadius: 8, border: "1px solid #111827", background: "#111827", color: "#fff", cursor: "pointer", fontWeight: 600 };

const fmt = (iso) => {
  try {
    return iso ? new Date(iso).toLocaleString("ro-RO", { dateStyle: "medium", timeStyle: "short" }) : "";
  } catch {
    return "";
  }
};

// showImages=false: editorul Admin are propria secțiune „Fotografii”
export default function AdminProductRequestSummary({ product, onResolved, showImages = true }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  if (!product) return null;

  const images = Array.isArray(product.images) ? product.images.filter(Boolean) : [];
  const request = product.reviewRequest || null;
  const open = request?.open === true;

  async function resolve() {
    setWorking(true);
    setError("");
    try {
      const data = await api(`/api/admin/products/${encodeURIComponent(product.id)}/review-request/resolve`, { method: "PATCH" });
      onResolved?.(data?.product?.reviewRequest || { ...request, open: false, resolvedAt: new Date().toISOString() });
    } catch (e) {
      setError(e?.data?.message || e?.message || "Solicitarea nu a putut fi marcată ca rezolvată.");
    } finally {
      setWorking(false);
    }
  }

  return (
    <section style={box} aria-label="Produsul și solicitarea furnizorului">
      <div>
        <strong>{product.title || "Produs fără titlu"}</strong>
        {product.service?.displayName ? (
          <span style={{ color: "#6b7280" }}> · {product.service.displayName}</span>
        ) : null}
      </div>

      {!showImages ? null : images.length ? (
        <div style={thumbs}>
          {images.slice(0, 8).map((src, i) => (
            <a key={`${src}-${i}`} href={src} target="_blank" rel="noreferrer" title={`Fotografia ${i + 1}`}>
              <img src={src} alt={`Fotografia ${i + 1}`} style={thumb} loading="lazy" />
            </a>
          ))}
          {images.length > 8 ? <span style={{ alignSelf: "center", color: "#6b7280" }}>+{images.length - 8}</span> : null}
        </div>
      ) : (
        <span style={{ color: "#6b7280" }}>Produsul nu are fotografii.</span>
      )}

      {request ? (
        <div style={{ display: "grid", gap: 6 }}>
          <div>
            <strong>Solicitarea furnizorului</strong>{" "}
            <span style={{ color: open ? "#b45309" : "#15803d" }}>
              {open ? "deschisă" : `rezolvată${request.resolvedAt ? ` (${fmt(request.resolvedAt)})` : ""}`}
            </span>
            {request.requestedAt ? <span style={{ color: "#6b7280" }}> · trimisă {fmt(request.requestedAt)}</span> : null}
          </div>
          <p style={note}>{request.note || "Furnizorul nu a lăsat un mesaj."}</p>
          {open ? (
            <div>
              <button type="button" style={btn} disabled={working} onClick={resolve}>
                {working ? "Se marchează…" : "Marchează solicitarea ca rezolvată"}
              </button>
              <span style={{ color: "#6b7280", marginLeft: 8, fontSize: 13 }}>Salvează întâi modificările configurației.</span>
            </div>
          ) : null}
          {error ? <div style={{ color: "#b91c1c" }} role="alert">{error}</div> : null}
        </div>
      ) : (
        <span style={{ color: "#6b7280" }}>Nu există o solicitare de ajutor de la furnizor pentru acest produs.</span>
      )}
    </section>
  );
}
