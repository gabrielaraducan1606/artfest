// src/pages/Admin/AdminDesktop/tabs/adminFairCatalogGallery.js
//
// Galeria editorului de prezentare (catalogul /cadou): ordonare, adăugare fără duplicate, limită.
// Funcții pure (testate în adminFairCatalogGallery.test.js); serverul validează din nou totul.

const PHOTO_EXT = /\.(jpe?g|png|webp|heic|heif|avif|gif|bmp|tiff?)$/i;

/** Fotografie acceptată: tip image/* sau extensie cunoscută (HEIC de pe unele telefoane vine fără tip). */
export function isAcceptedPhoto(file) {
  return /^image\//i.test(String(file?.type || "")) || PHOTO_EXT.test(String(file?.name || ""));
}

/** Mută elementul de pe poziția `from` pe `to` (0 = fotografia principală). */
export function galleryMove(list, from, to) {
  const n = list.length;
  if (from < 0 || from >= n || to < 0 || to >= n || from === to) return list;
  const out = [...list];
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
}

/** Adaugă la final, fără duplicate și fără a depăși limita. */
export function galleryAdd(list, url, max = 12) {
  const u = String(url || "").trim();
  if (!u || list.includes(u) || list.length >= max) return list;
  return [...list, u];
}
