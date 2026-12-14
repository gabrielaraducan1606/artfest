// node --test src/pages/Admin/AdminDesktop/tabs/adminFairCatalogGallery.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { galleryAdd, galleryMove, isAcceptedPhoto } from "./adminFairCatalogGallery.js";

test("ordonare + fotografia principală", () => {
  const l = ["a", "b", "c", "d"];
  assert.deepEqual(galleryMove(l, 2, 0), ["c", "a", "b", "d"], "★ = mutare pe poziția 0");
  assert.deepEqual(galleryMove(l, 0, 1), ["b", "a", "c", "d"]);
  assert.deepEqual(galleryMove(l, 3, 2), ["a", "b", "d", "c"]);
  assert.equal(galleryMove(l, 0, 9), l, "în afara listei => neschimbat");
  assert.deepEqual(l, ["a", "b", "c", "d"], "lista originală nu se modifică");
});

test("adăugare: fără duplicate, maximum 12", () => {
  assert.deepEqual(galleryAdd(["a"], "a"), ["a"]);
  assert.deepEqual(galleryAdd(["a"], " b "), ["a", "b"]);
  assert.deepEqual(galleryAdd(["a"], ""), ["a"]);
  const full = Array.from({ length: 12 }, (_, i) => `u${i}`);
  assert.equal(galleryAdd(full, "x").length, 12);
});

test("formate: HEIC fără tip MIME (telefon) e acceptat; PDF nu", () => {
  assert.equal(isAcceptedPhoto({ type: "", name: "IMG_0001.HEIC" }), true);
  assert.equal(isAcceptedPhoto({ type: "image/heic", name: "x" }), true);
  assert.equal(isAcceptedPhoto({ type: "image/jpeg", name: "a.jpg" }), true);
  assert.equal(isAcceptedPhoto({ type: "application/pdf", name: "a.pdf" }), false);
});
