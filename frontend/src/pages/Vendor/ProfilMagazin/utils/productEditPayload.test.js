// Editarea unui produs existent din editorul de produs (ProductModal, pagina produsului,
// „Modificări solicitate”): salvarea fără modificări nu scrie nimic, iar modificarea unui
// singur câmp trimite doar acel câmp (+ grupul lui validat împreună). Fără rețea.
// Rulare: node --test src/pages/Vendor/ProfilMagazin/utils/productEditPayload.test.js

import { test } from "node:test";
import assert from "node:assert/strict";

import { productFormFromApi } from "./productFormFromApi.js";
import { buildProductEditPayload } from "./productEditPayload.js";
import { SHIPPING_PROFILE_FIELDS } from "../../../../utils/productShippingForm.js";

// produs complet, cu tot ce poate avea: variante cu id-uri, prețuri pe combinații,
// personalizare, categorii multiple, câmpuri opționale, GPSR, colet, video
function fullProduct(extra = {}) {
  return {
    id: "p-1",
    title: "Lumânare parfumată din ceară de soia",
    description: "Turnată manual, fitil de bumbac.",
    priceCents: 8950,
    currency: "RON",
    images: ["https://cdn.test/a.jpg", "https://cdn.test/b.jpg"],
    videoUrl: "https://cdn.test/v.mp4",
    videoMuted: true,
    category: "lumanari",
    additionalCategories: ["cadouri", "decor-casa"],
    isActive: true,
    isHidden: false,
    acceptsCustom: true,
    availability: "MADE_TO_ORDER",
    leadTimeDays: 4,
    readyQty: null,
    nextShipDate: null,
    color: "alb",
    materialMain: "ceară de soia",
    technique: "turnat manual",
    styleTags: ["minimalist", "rustic"],
    occasionTags: ["zi de naștere"],
    dimensions: "8 x 10 cm",
    careInstructions: "Nu lăsa nesupravegheată.",
    specialNotes: "Fiecare piesă este unică.",
    shippingWeightGrams: 450,
    isOwnManufacturer: true,
    manufacturerInEU: null,
    safetyWarnings: "Nu lăsa la îndemâna copiilor.",
    isForChildren: false,
    orderMode: "OPTIONS",
    optionsSchema: [
      {
        id: "opt-arome",
        key: "aroma",
        label: "Aromă",
        required: true,
        values: [
          { id: "v-lav", label: "Lavandă", priceDeltaCents: 0 },
          { id: "v-van", label: "Vanilie", priceDeltaCents: 500 },
        ],
        combinationPriceOverrides: [{ selections: { aroma: "Vanilie" }, priceCents: 9900 }],
      },
    ],
    customSchema: [{ id: "c-nume", key: "nume", label: "Nume pe etichetă", type: "text", required: false }],
    repeatedGroups: [],
    quoteSchema: [],
    ...extra,
  };
}

test("salvarea fără modificări nu scrie nimic (nici câmpurile ascunse, nici variantele)", () => {
  const original = productFormFromApi(fullProduct());
  const edited = structuredClone(original);
  const r = buildProductEditPayload(original, edited);
  assert.deepEqual(r.payload, {});
  assert.equal(r.unchanged, true);
});

test("modificarea unui singur câmp trimite doar acel câmp; restul (variante, categorii, GPSR, SEO) rămâne neatins", () => {
  const original = productFormFromApi(fullProduct());
  const r = buildProductEditPayload(original, { ...original, price: 95 });
  assert.deepEqual(r.payload, { price: 95 });
  // un câmp din „Informații suplimentare”
  const r2 = buildProductEditPayload(original, { ...original, dimensions: "8 x 12 cm" });
  assert.deepEqual(r2.payload, { dimensions: "8 x 12 cm" });
  // descrierea (titlul și descrierea alimentează SEO-ul produsului): doar ea pleacă
  const r3 = buildProductEditPayload(original, { ...original, description: "Text nou" });
  assert.deepEqual(Object.keys(r3.payload), ["description"]);
});

test("câmpurile validate împreună pleacă împreună: disponibilitatea, configurația de comandă, coletul", () => {
  const original = productFormFromApi(fullProduct());
  const r = buildProductEditPayload(original, { ...original, leadTimeDays: "6" });
  assert.deepEqual(Object.keys(r.payload).sort(), ["availability", "leadTimeDays", "nextShipDate", "readyQty"]);
  assert.equal(r.payload.leadTimeDays, 6);
  // o variantă modificată -> configurația întreagă, cu id-urile și prețurile pe combinații păstrate
  const options = structuredClone(original.optionsSchema);
  options[0].values[1].priceDeltaCents = 700;
  const r2 = buildProductEditPayload(original, { ...original, optionsSchema: options });
  assert.ok(r2.changed.includes("optionsSchema") && r2.changed.includes("customSchema"));
  assert.equal(r2.payload.optionsSchema[0].values[0].id, "v-lav");
  assert.deepEqual(r2.payload.optionsSchema[0].combinationPriceOverrides, [{ selections: { aroma: "Vanilie" }, priceCents: 9900 }]);
  assert.equal(r2.payload.customSchema[0].id, "c-nume");
  assert.equal(r2.payload.price, undefined);
  // greutatea coletului: tot profilul de colet (validat împreună)
  const r3 = buildProductEditPayload(original, { ...original, shippingWeightGrams: "500" });
  for (const field of SHIPPING_PROFILE_FIELDS) assert.ok(field in r3.payload, field);
  assert.equal(r3.payload.shippingWeightGrams, "500");
});

test("categoriile multiple: păstrate dacă nu sunt atinse; lista absentă din API rămâne absentă", () => {
  const original = productFormFromApi(fullProduct());
  assert.deepEqual(original.additionalCategories, ["cadouri", "decor-casa"]);
  const r = buildProductEditPayload(original, { ...original, title: "Titlu nou" });
  assert.equal("additionalCategories" in r.payload, false);
  // eliminarea individuală a unei categorii: doar lista pleacă
  const r2 = buildProductEditPayload(original, { ...original, additionalCategories: ["cadouri"] });
  assert.deepEqual(r2.payload, { additionalCategories: ["cadouri"] });
  // produs vechi fără listă în API: nu se trimite o listă goală
  const legacy = productFormFromApi(fullProduct({ additionalCategories: undefined }));
  assert.equal("additionalCategories" in legacy, false);
  assert.deepEqual(buildProductEditPayload(legacy, { ...legacy }).payload, {});
});

test("valori goale / implicite nu suprascriu datele existente: produs vechi cu câmpuri lipsă sau formă veche", () => {
  // produs vechi: fără stoc, fără greutate, schema de personalizare în forma { fields }
  const old = fullProduct({
    availability: "READY",
    leadTimeDays: null,
    readyQty: null,
    shippingWeightGrams: null,
    orderMode: "OPTIONS",
    customSchema: { fields: [{ key: "nume", label: "Nume", type: "text" }] },
  });
  const original = productFormFromApi(old);
  assert.equal(original.customSchema.length, 1, "forma veche e citită, nu apare goală");
  const r = buildProductEditPayload(original, { ...original, title: "Titlu corectat" });
  assert.deepEqual(r.payload, { title: "Titlu corectat" });
});

test("confirmarea GPSR pleacă doar când e bifată; singură nu modifică alte câmpuri", () => {
  const original = productFormFromApi(fullProduct());
  const r = buildProductEditPayload(original, { ...original, gpsrConfirmed: true, gpsrConfirmationSource: "product_modal" });
  assert.deepEqual(Object.keys(r.payload), ["gpsrConfirmation"]);
  assert.equal(r.unchanged, false);
});

test("validările rămân: titlul șters nu se salvează", () => {
  const original = productFormFromApi(fullProduct());
  assert.throws(() => buildProductEditPayload(original, { ...original, title: "  " }), /titlu/i);
});
