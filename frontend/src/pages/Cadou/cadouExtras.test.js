import { test } from "node:test";
import assert from "node:assert/strict";
import { accessoryOptions, cartTotalsView, wrapOptions } from "./cadouExtras.js";

const opt = (id, kind, maxQty = 5) => ({ id, kind, name: id, priceCents: 400, maxQty });

test("accesorii: pungi + accesorii disponibile; împachetarea separat; fără stoc => nu apar", () => {
  const list = [opt("bag-s", "BAG"), opt("letter", "ACCESSORY"), opt("set7", "ACCESSORY", 0), opt("wrap", "WRAP")];
  assert.deepEqual(accessoryOptions(list).map((p) => p.id), ["bag-s", "letter"]);
  assert.deepEqual(wrapOptions(list).map((p) => p.id), ["wrap"]);
  assert.deepEqual(accessoryOptions(null), []);
  assert.deepEqual(accessoryOptions([opt("x", "ACCESSORY", 0)]), [], "nimic disponibil => secțiunea lipsește");
});

test("totaluri: subtotal cadouri, subtotal accesorii, reducere, total la ridicare", () => {
  const t = cartTotalsView({ productsListCents: 22000, productsDiscountCents: 1100, productsCents: 20900, bagsCents: 1300, wrapCents: 1000, totalCents: 23200 });
  assert.deepEqual(t, { giftsCents: 22000, extrasCents: 2300, discountCents: 1100, totalCents: 23200 });
  assert.equal(t.giftsCents + t.extrasCents - t.discountCents, t.totalCents);
  assert.deepEqual(cartTotalsView(null), { giftsCents: 0, extrasCents: 0, discountCents: 0, totalCents: 0 });
});
