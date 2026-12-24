// „Editează cu AI”: galeria (originalul rămâne, limita respectată), cererea, validarea locală. Fără rețea.
// Rulare: node --test src/features/aiImageEditor/aiImageEditorLogic.test.js
import { test } from "node:test";
import assert from "node:assert/strict";

import { addEditedImage, imageEditErrorText, imageEditMissing, imageEditRequestBody, newImageEditRequestId } from "./aiImageEditorLogic.js";

const options = { operations: [{ key: "catalog_white" }, { key: "themed_decor", needsTheme: true }, { key: "custom", needsInstructions: true }] };

test("rezultatul acceptat: adăugat lângă original sau ca imagine principală; originalul rămâne", () => {
  const imgs = ["a.jpg", "b.jpg"];
  assert.deepEqual(addEditedImage(imgs, "ai.webp").images, ["a.jpg", "b.jpg", "ai.webp"]);
  assert.deepEqual(addEditedImage(imgs, "ai.webp", { asMain: true }).images, ["ai.webp", "a.jpg", "b.jpg"]);
  assert.deepEqual(imgs, ["a.jpg", "b.jpg"], "lista inițială neatinsă");
});

test("limita de fotografii: fără înlocuire automată, mesaj clar", () => {
  const full = Array.from({ length: 12 }, (_, i) => `p${i}.jpg`);
  const r = addEditedImage(full, "ai.webp", { asMain: true });
  assert.deepEqual(r.images, full);
  assert.match(r.error, /12 fotografii/);
});

test("cererea: fiecare generare explicită are cheie proprie; tema personalizată separată", () => {
  const a = newImageEditRequestId();
  const b = newImageEditRequestId();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{8,80}$/);
  const body = imageEditRequestBody({ imageUrl: "u", operation: "themed_decor", theme: "custom", customTheme: "Ziua orașului", format: "story" }, a);
  assert.deepEqual([body.theme, body.customTheme, body.format, body.quality, body.requestId], [undefined, "Ziua orașului", "story", "standard", a]);
});

test("validarea locală înainte de generare", () => {
  assert.equal(imageEditMissing({ operation: "catalog_white" }, options), "Alege fotografia.");
  assert.equal(imageEditMissing({ imageUrl: "u", operation: "themed_decor" }, options), "Alege tema sau scrie ocazia.");
  assert.equal(imageEditMissing({ imageUrl: "u", operation: "custom", instructions: "ab" }, options), "Scrie instrucțiunile.");
  assert.equal(imageEditMissing({ imageUrl: "u", operation: "catalog_white" }, options), "");
});

test("mesajele de eroare pentru furnizor", () => {
  assert.match(imageEditErrorText({ data: { error: "ai_credits_unavailable" } }), /suficiente credite/);
  assert.match(imageEditErrorText({}), /restituite/);
});
