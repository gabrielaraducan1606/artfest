// Cardul „Această acțiune folosește N credite AI. Confirmi?” din asistentul furnizorului.
// Vezi creditConfirmationView.js. Stiluri inline, ca restul blocurilor din VendorAssistant.

import { creditsLabel } from "../creditConfirmationView.js";

export default function CreditConfirmationCard({ confirmation, busy, onConfirm, onCancel }) {
  if (!confirmation) return null;
  return (
    <div
      role="group"
      aria-label="Confirmarea costului în credite AI"
      style={{
        marginBottom: 10,
        padding: "10px 12px",
        border: "1px solid rgba(70, 45, 35, 0.16)",
        borderRadius: 12,
        background: "#fcfaf8",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        fontSize: 13,
      }}
    >
      <strong>Acțiune AI cu cost: {creditsLabel(confirmation.credits)}</strong>
      <span style={{ color: "#6b5a53" }}>
        Întrebările despre Artfest rămân gratuite. Creditele se consumă doar dacă confirmi.
      </span>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          style={{
            border: "none",
            borderRadius: 10,
            padding: "8px 14px",
            background: "#6f4e43",
            color: "#fff",
            fontWeight: 700,
            cursor: busy ? "default" : "pointer",
            minHeight: 36,
          }}
        >
          Confirmă ({creditsLabel(confirmation.credits)})
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          style={{
            border: "1px solid rgba(70, 45, 35, 0.2)",
            borderRadius: 10,
            padding: "8px 14px",
            background: "transparent",
            cursor: busy ? "default" : "pointer",
            minHeight: 36,
          }}
        >
          Anulează
        </button>
      </div>
    </div>
  );
}
