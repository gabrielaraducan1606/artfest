// Editorul de produs din Admin (formularul compact): fotografii, câmpuri vechi păstrate, payload doar cu diferențe.
// Rulare: node --test src/pages/Admin/AdminDesktop/tabs/adminProductEditForm.test.js
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ADMIN_EDITABLE_KEYS,
  buildAdminProductPatch,
  countFilledExtraFields,
  moveImage,
  productToAdminForm,
  removeImage,
  setMainImage,
  validateAdminProductForm,
} from "./adminProductEditForm.js";

const PRODUCT = {
  id: "p1",
  title: "Cană",
  description: "Cană pictată",
  priceCents: 4500,
  images: ["a.jpg", "b.jpg", "c.jpg"],
  category: "home_ceramica-lut",
  additionalCategories: [{ category: "cadouri" }],
  materialMain: "lut",
  dimensions: "10 cm",
  careInstructions: "Spălare manuală",
  orderMode: "OPTIONS",
  optionsSchema: [{ key: "marime", label: "Mărime", options: ["Mică", "Mare"] }],
  customSchema: [{ key: "nume", label: "Nume" }],
  availability: "READY",
  readyQty: 3,
};

test("fotografii: mutare, principală, eliminare (ultima nu se poate elimina)", () => {
  const imgs = ["a", "b", "c"];
  assert.deepEqual(moveImage(imgs, 0, 1), ["b", "a", "c"]);
  assert.deepEqual(moveImage(imgs, 2, 5), imgs);
  assert.deepEqual(setMainImage(imgs, 2), ["c", "a", "b"]);
  assert.deepEqual(removeImage(imgs, 1), ["a", "c"]);
  assert.deepEqual(removeImage(["a"], 0), ["a"]);
  assert.deepEqual(imgs, ["a", "b", "c"], "lista originală nu e modificată");
});

test("imaginile se trimit doar când s-au schimbat; câmpurile neschimbate nu pleacă", () => {
  const initial = productToAdminForm(PRODUCT);
  assert.ok(ADMIN_EDITABLE_KEYS.includes("images"));
  assert.deepEqual(buildAdminProductPatch(initial, { ...initial }), {});
  const patch = buildAdminProductPatch(initial, { ...initial, images: setMainImage(initial.images, 2) });
  assert.deepEqual(patch, { images: ["c.jpg", "a.jpg", "b.jpg"] });
});

test("titlul schimbat -> doar titlul; variantele, personalizarea și câmpurile vechi rămân neatinse", () => {
  const initial = productToAdminForm(PRODUCT);
  assert.deepEqual(buildAdminProductPatch(initial, { ...initial, title: "Cană nouă" }), { title: "Cană nouă" });
});

test("categoriile suplimentare sunt încărcate și trimise doar la modificare", () => {
  const initial = productToAdminForm(PRODUCT);
  assert.deepEqual(initial.additionalCategories, ["cadouri"]);
  assert.deepEqual(buildAdminProductPatch(initial, { ...initial, additionalCategories: [] }), { additionalCategories: [] });
  // API fără listă -> nu o atingem
  const noList = productToAdminForm({ ...PRODUCT, additionalCategories: undefined });
  assert.equal("additionalCategories" in noList, false);
});

test("câmpurile vechi cu date sunt numărate (secțiunea se deschide singură)", () => {
  assert.equal(countFilledExtraFields(productToAdminForm(PRODUCT)), 3);
  assert.equal(countFilledExtraFields(productToAdminForm({ ...PRODUCT, materialMain: "", dimensions: "", careInstructions: "" })), 0);
});

test("validare: produsul nu poate rămâne fără fotografii", () => {
  const initial = productToAdminForm(PRODUCT);
  const form = { ...initial, images: [] };
  assert.match(validateAdminProductForm(form, buildAdminProductPatch(initial, form)), /cel puțin o fotografie/);
});

test("galeria comună în Admin: tragere, principală, eliminare (minimum 1), fără adăugare", async () => {
  const { adminPhotoGallery } = await import("./adminProductEditForm.js");
  let images = ["a.jpg", "b.jpg", "c.jpg"];
  const onChange = (next) => {
    images = next;
  };
  let gallery = adminPhotoGallery(images, onChange);
  assert.equal(gallery.state.remaining, 7);
  assert.equal(gallery.state.items[0].status, "done");
  gallery.queue.moveTo(gallery.state.items[2].id, 0); // tragere pe prima poziție
  assert.deepEqual(images, ["c.jpg", "a.jpg", "b.jpg"]);
  gallery = adminPhotoGallery(images, onChange);
  gallery.queue.makeMain(gallery.state.items[2].id);
  assert.deepEqual(images, ["b.jpg", "c.jpg", "a.jpg"]);
  gallery = adminPhotoGallery(images, onChange);
  gallery.queue.move(gallery.state.items[0].id, 1);
  assert.deepEqual(images, ["c.jpg", "b.jpg", "a.jpg"]);
  gallery = adminPhotoGallery(["x.jpg"], onChange);
  gallery.queue.remove(gallery.state.items[0].id);
  assert.deepEqual(images, ["x.jpg"], "ultima fotografie rămâne");
  assert.deepEqual(await gallery.queue.addFiles([{}]), { added: 0, rejected: [] });
});
