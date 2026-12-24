// src/features/aiImageEditor/aiImageEditorLogic.js
//
// „Editează cu AI”: părțile fără interfață ale editorului de imagini.
//   - fiecare generare pornită EXPLICIT are propriul requestId (dublu-click = aceeași cerere, fără dublă debitare;
//     „Regenerează” = cerere nouă, confirmată de furnizor);
//   - rezultatul se adaugă în galerie DOAR la confirmare; originalul rămâne; limita de fotografii e respectată.

import { MAX_PRODUCT_PHOTOS } from "../../lib/productImages/productImageRules.js";

export const IMAGE_EDIT_API = "/api/ai/product-image-edit";
export const IMAGE_EDIT_CREDIT_FEATURE = "product_image_enhance";

export function newImageEditRequestId() {
  const rnd = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `img-${rnd}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
}

/** Corpul cererii; validarea completă e pe server. */
export function imageEditRequestBody(choice, requestId) {
  return {
    imageUrl: choice.imageUrl,
    operation: choice.operation,
    theme: choice.operation === "themed_decor" && choice.theme !== "custom" ? choice.theme : undefined,
    customTheme: choice.operation === "themed_decor" && choice.theme === "custom" ? choice.customTheme : undefined,
    format: choice.format || "original",
    quality: choice.quality || "standard",
    instructions: (choice.instructions || "").trim() || undefined,
    requestId,
  };
}

/** Ce lipsește înainte de generare (butonul rămâne dezactivat până e complet). */
export function imageEditMissing(choice, options) {
  if (!choice.imageUrl) return "Alege fotografia.";
  const op = (options?.operations || []).find((o) => o.key === choice.operation);
  if (!op) return "Alege stilul.";
  if (op.needsTheme && !(choice.theme && (choice.theme !== "custom" || (choice.customTheme || "").trim().length >= 3))) return "Alege tema sau scrie ocazia.";
  if (op.needsInstructions && (choice.instructions || "").trim().length < 5) return "Scrie instrucțiunile.";
  return "";
}

/**
 * Rezultatul acceptat -> galeria. Originalul rămâne; `asMain` îl pune primul.
 * @returns {{ images: string[], error: string }}
 */
export function addEditedImage(images, url, { asMain = false, max = MAX_PRODUCT_PHOTOS } = {}) {
  const list = Array.isArray(images) ? images.filter(Boolean) : [];
  if (!url) return { images: list, error: "Rezultatul lipsește." };
  if (list.includes(url)) return { images: asMain ? [url, ...list.filter((u) => u !== url)] : list, error: "" };
  if (list.length >= max) {
    return { images: list, error: `Produsul are deja ${max} fotografii (limita). Șterge o fotografie ca să adaugi imaginea editată.` };
  }
  return { images: asMain ? [url, ...list] : [...list, url], error: "" };
}

export function progressText(seconds) {
  if (seconds < 10) return "Pregătesc fotografia…";
  if (seconds < 40) return "Editez imaginea cu AI…";
  if (seconds < 90) return "Mai durează puțin: editările detaliate pot dura până la un minut și jumătate…";
  return "Durează mai mult decât de obicei. Poți aștepta; creditele se debitează doar dacă rezultatul e gata.";
}

const ERROR_TEXTS = {
  ai_credits_unavailable: "Nu ai suficiente credite AI pentru această editare.",
  ai_credits_temporarily_unavailable: "Creditele AI nu pot fi verificate acum. Încearcă din nou în câteva minute.",
  ai_image_editing_disabled: "Editarea cu AI nu este disponibilă momentan.",
  image_edit_busy: "Sunt multe editări în curs. Încearcă din nou peste un minut.",
  premium_not_available: "Calitatea superioară nu este încă disponibilă.",
  image_not_allowed: "Se pot edita doar fotografiile încărcate pe Artfest. Așteaptă finalizarea încărcării.",
};

export function imageEditErrorText(error) {
  const code = error?.data?.error || error?.error || "";
  return ERROR_TEXTS[code] || error?.data?.message || error?.message || "Editarea nu a reușit. Creditele rezervate au fost restituite.";
}
