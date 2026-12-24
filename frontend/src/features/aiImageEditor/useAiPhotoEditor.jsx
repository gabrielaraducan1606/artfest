// src/features/aiImageEditor/useAiPhotoEditor.jsx
//
// „✨ Editează cu AI” direct pe fiecare fotografie încărcată (selectorul comun ProductPhotoUploader),
// la adăugarea și la editarea produsului (Smart Listing). Rezultatul acceptat intră în aceeași coadă
// de fotografii, lângă original (sau primul); nimic nu se înlocuiește. Doar cu comutatorul activ.
import { useState } from "react";

import { AI_PRODUCT_IMAGE_EDITOR_ENABLED } from "../../config/features.js";
import AiImageEditorModal from "./AiImageEditorModal.jsx";
import { addEditedImage } from "./aiImageEditorLogic.js";
import styles from "./AiImageEditor.module.css";

// fereastra Smart Listing are z-index 1000000: editorul se deschide deasupra ei
const ABOVE_SMART_LISTING = 1000100;

export function useAiPhotoEditor({ queue, state, resolveUrl = (url) => url, enabled = AI_PRODUCT_IMAGE_EDITOR_ENABLED, zIndex = ABOVE_SMART_LISTING }) {
  const [openUrl, setOpenUrl] = useState(null);
  const urls = Array.isArray(state?.urls) ? state.urls : [];

  const renderItemExtra = (item) => {
    if (!enabled || item?.status !== "done" || !item.url) return null;
    return (
      <button
        type="button"
        className={styles.photoBtn}
        onClick={() => setOpenUrl(item.url)}
        aria-label={`Editează cu AI fotografia ${urls.indexOf(item.url) + 1}`}
        title="Fundal de catalog, studio, lumină, decor sau imagine de promovare. Originalul rămâne."
      >
        ✨ Editează cu AI
      </button>
    );
  };

  const modal =
    enabled && openUrl !== null ? (
      <AiImageEditorModal
        open
        images={urls}
        initialIndex={Math.max(0, urls.indexOf(openUrl))}
        resolveUrl={resolveUrl}
        zIndex={zIndex}
        onClose={() => setOpenUrl(null)}
        onApply={(_images, info) => queue?.syncUrls(addEditedImage(urls, info.url, { asMain: info.asMain }).images)}
      />
    ) : null;

  return { renderItemExtra: enabled ? renderItemExtra : null, modal };
}
