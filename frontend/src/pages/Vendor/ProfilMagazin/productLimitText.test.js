import test from "node:test";
import assert from "node:assert/strict";
import { productLimitCounter, productLimitMessage } from "./productLimitText.js";

test("contorul limitei: „32 din 50 de produse”; fără limită nu se afișează", () => {
  assert.equal(productLimitCounter({ maxProducts: 50, currentProducts: 32 }), "32 din 50 de produse");
  assert.equal(productLimitCounter({ maxProducts: null, currentProducts: 400 }), null);
  assert.equal(productLimitCounter(null), null);
  assert.equal(productLimitCounter({ maxProducts: 150, currentProducts: 3 }), "3 din 150 de produse");
  assert.equal(productLimitCounter({ maxProducts: 12, currentProducts: 3 }), "3 din 12 produse");
});

test("mesajul limitei: la limită / peste limită; produsele existente rămân disponibile", () => {
  assert.equal(productLimitMessage({ maxProducts: 50, currentProducts: 20, canAdd: true }), null);
  assert.match(productLimitMessage({ maxProducts: 50, currentProducts: 50, canAdd: false }), /toate cele 50 de locuri/);
  const over = productLimitMessage({ maxProducts: 50, currentProducts: 72, canAdd: false });
  assert.match(over, /72 de produse, peste limita de 50/);
  assert.match(over, /rămân disponibile și le poți edita/);
  assert.match(over, /abonament superior/);
});
