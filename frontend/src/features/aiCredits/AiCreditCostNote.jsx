// src/features/aiCredits/AiCreditCostNote.jsx
//
// Costul în credite al unei acțiuni AI, afișat ÎNAINTEA butonului care o pornește (ex. „Completează automat cu AI”).
// Tariful vine de pe server (prețurile din Admin, /api/vendor/ai-credits/summary -> prices); nu se calculează aici.
// Nu apare dacă portofelul de credite nu e activat sau tariful nu se poate citi - nu blochează acțiunea și nu o pornește.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../../lib/api";
import { AI_CREDITS_BASE, formatCredits, priceText } from "./aiCreditsView.js";

const DEFAULT_TAIL = "Se consumă doar dacă alegi completarea cu AI; completarea manuală e gratuită.";

// tail: textul de după cost (implicit cel al completării cu AI); buyHref: link spre cumpărarea creditelor
export default function AiCreditCostNote({ feature, style, tail = DEFAULT_TAIL, buyHref = "" }) {
  const [info, setInfo] = useState(null);
  useEffect(() => {
    let alive = true;
    api(`${AI_CREDITS_BASE}/summary`)
      .then((d) => {
        if (!alive || !d?.enabled) return;
        const cost = priceText(d.prices, feature);
        if (cost) setInfo({ cost, balance: d.available ? Math.max(0, Number(d.credits) || 0) : null });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [feature]);
  if (!info) return null;
  return (
    <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--color-muted)", textAlign: "center", ...style }} data-testid="ai-credit-cost">
      Costă {info.cost}
      {info.balance !== null ? ` · ai ${formatCredits(info.balance)}` : ""}. {tail}
      {buyHref ? (
        <>
          {" "}
          <Link to={buyHref} target="_blank" rel="noopener" style={{ color: "var(--color-primary)", fontWeight: 600 }}>
            Cumpără credite
          </Link>
        </>
      ) : null}
    </p>
  );
}
