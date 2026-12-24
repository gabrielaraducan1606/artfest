// backend/src/middleware/aiImageEditingGate.js
//
// Oprire TEMPORARĂ a editării / generării fotografiilor cu AI (modelul
// gpt-image-1, retras de OpenAI pe 2026-10-23), până la decizia de migrare.
//
//   AI_IMAGE_EDITING_ENABLED = "1" / "true" -> pornit
//   orice altă valoare sau nesetat          -> OPRIT (și local)
//
// Oprit -> endpointurile răspund 503 ai_image_editing_disabled ÎNAINTE de
// orice procesare (fără descărcare de imagine, fără OpenAI, fără R2).
// Implementarea rutelor rămâne neschimbată, pentru reactivare.
//
// Folosit pe:
//   POST /api/ai/product-image-enhance                    (aiRoutes.js)
//   POST /api/admin/homepage-features/:id/generate-image  (adminHomepageFeatureRoutes.js)
//
// NU se aplică analizei fotografiilor (/api/ai/product-analyze etc.),
// încărcării în R2 sau administrării produselor.
//
// Flag-ul pereche din frontend: AI_IMAGE_EDITING_ENABLED (frontend/src/config/features.js).

export const AI_IMAGE_EDITING_DISABLED_ERROR = "ai_image_editing_disabled";
export const AI_IMAGE_EDITING_DISABLED_MESSAGE = "Funcționalitate temporar indisponibilă";

export function isAiImageEditingEnabled(env = process.env) {
  const raw = String(env.AI_IMAGE_EDITING_ENABLED ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function requireAiImageEditingEnabled(_req, res, next) {
  if (isAiImageEditingEnabled()) return next();
  return res.status(503).json({
    ok: false,
    error: AI_IMAGE_EDITING_DISABLED_ERROR,
    message: AI_IMAGE_EDITING_DISABLED_MESSAGE,
  });
}

/*
 * Editorul profesional de imagini al produselor („Editează cu AI”, /api/ai/product-image-edit):
 * comutator PROPRIU, separat de fluxurile vechi de mai sus (care rămân oprite).
 *
 *   AI_PRODUCT_IMAGE_EDITOR_ENABLED = "1" / "true"  -> pornit LOCAL / DEV
 *   pe un server publicat (NODE_ENV=production, Render, Vercel) rămâne OPRIT, chiar cu variabila setată,
 *   până la aprobarea explicită AI_PRODUCT_IMAGE_EDITOR_PRODUCTION=approved.
 */
export function isProductImageEditorEnabled(env = process.env) {
  const raw = String(env.AI_PRODUCT_IMAGE_EDITOR_ENABLED ?? "").trim().toLowerCase();
  if (raw !== "1" && raw !== "true") return false;
  const deployed = String(env.NODE_ENV ?? "").trim().toLowerCase() === "production" || Boolean(env.RENDER || env.RENDER_SERVICE_ID || env.VERCEL);
  return !deployed || String(env.AI_PRODUCT_IMAGE_EDITOR_PRODUCTION ?? "").trim() === "approved";
}

export function requireProductImageEditorEnabled(_req, res, next) {
  if (isProductImageEditorEnabled()) return next();
  return res.status(503).json({ error: AI_IMAGE_EDITING_DISABLED_ERROR, message: AI_IMAGE_EDITING_DISABLED_MESSAGE });
}
