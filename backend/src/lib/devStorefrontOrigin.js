// backend/src/lib/devStorefrontOrigin.js
//
// DOAR în dezvoltare: magazinele independente rulează local pe subdomenii *.localhost ale aplicației
// (ex. http://atelier-a-test.ro.localhost:5173, cu domeniile simulate din Admin). Cererile POST (coșul,
// fotografia de personalizare) trimit antetul Origin al subdomeniului, pe care lista CORS_ORIGIN nu îl conține.
// Se acceptă un astfel de Origin numai dacă http://localhost:<același port> e deja permis și mediul NU e
// producție. În producție întoarce mereu false: domeniile reale ale magazinelor vor avea regula lor
// (etapa de găzduire / checkout), nu aceasta.

const DEV_SUBDOMAIN = /^http:\/\/([a-z0-9-]+\.)+localhost(:\d{1,5})?$/;

export function isDevStorefrontOrigin(origin, { allowedOrigins = [], env = process.env } = {}) {
  if (env.NODE_ENV === "production") return false;
  const o = String(origin || "").replace(/\/$/, "").toLowerCase();
  const match = DEV_SUBDOMAIN.exec(o);
  if (!match) return false;
  const port = match[2] || "";
  return allowedOrigins.includes(`http://localhost${port}`);
}
