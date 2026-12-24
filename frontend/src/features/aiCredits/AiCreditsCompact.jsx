// src/features/aiCredits/AiCreditsCompact.jsx
//
// Afișarea compactă a soldului în asistentul AI: „Credite AI: 18 · întrebările sunt gratuite”.
// Nu apare dacă portofelul nu e activat sau soldul nu se poate citi (nu blochează asistentul).

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import styles from "./AiCredits.module.css";
import { AI_CREDITS_BASE, formatCredits } from "./aiCreditsView.js";

export default function AiCreditsCompact({ refreshKey = 0 }) {
  const [credits, setCredits] = useState(null);

  useEffect(() => {
    let alive = true;
    api(`${AI_CREDITS_BASE}/summary`)
      .then((d) => alive && setCredits(d?.enabled && d.available ? Math.max(0, Number(d.credits) || 0) : null))
      .catch(() => alive && setCredits(null));
    return () => {
      alive = false;
    };
  }, [refreshKey]);

  if (credits === null) return null;
  return (
    <span className={styles.compact} aria-label={`Credite AI disponibile: ${credits}. Întrebările sunt gratuite.`}>
      <span>
        Credite AI: <span className={styles.compactValue}>{formatCredits(credits)}</span>
      </span>
      <span aria-hidden="true">·</span>
      <span>întrebările sunt gratuite</span>
      <span aria-hidden="true">·</span>
      <Link to="/desktop#credite-ai">detalii</Link>
    </span>
  );
}
