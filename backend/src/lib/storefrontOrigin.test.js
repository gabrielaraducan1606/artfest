import test from "node:test";
import assert from "node:assert/strict";
import { createStorefrontOriginCheck, isStorefrontOriginPath, originHost } from "./storefrontOrigin.js";

test("doar originile https fără port / cale; doar rutele magazinului", () => {
  assert.equal(originHost("https://Atelier.ro"), "atelier.ro");
  assert.equal(originHost("http://atelier.ro"), null);
  assert.equal(originHost("https://atelier.ro:8443"), null);
  assert.equal(originHost("https://atelier.ro/cale"), null);
  assert.equal(originHost("nu-e-url"), null);
  assert.equal(isStorefrontOriginPath("/api/storefront/checkout/place"), true);
  assert.equal(isStorefrontOriginPath("/api/upload/customization"), true);
  assert.equal(isStorefrontOriginPath("/api/public/customization-quantity/p1"), true);
  assert.equal(isStorefrontOriginPath("/api/auth/login"), false);
  assert.equal(isStorefrontOriginPath("/api/vendor/orders"), false);
  assert.equal(isStorefrontOriginPath("/api/upload/customizationX"), false);
});

test("oprit implicit; pornit: doar domeniile unor magazine live, cu cache scurt", async () => {
  let calls = 0;
  const resolve = async ({ host }) => (calls++, { state: host === "atelier.ro" ? "live" : host === "suspendat.ro" ? "suspended" : "unknown" });
  const off = createStorefrontOriginCheck({ resolve, env: {} });
  assert.equal(await off("https://atelier.ro"), false);
  assert.equal(calls, 0);

  let t = 0;
  const on = createStorefrontOriginCheck({ resolve, env: { STOREFRONT_DOMAIN_CORS: "on" }, now: () => t });
  assert.equal(await on("https://atelier.ro"), true);
  assert.equal(await on("https://atelier.ro"), true);
  assert.equal(calls, 1, "a doua cerere vine din cache");
  assert.equal(await on("https://suspendat.ro"), false);
  assert.equal(await on("https://altcineva.ro"), false);
  assert.equal(await on("http://atelier.ro"), false);
  t = 61_000;
  await on("https://atelier.ro");
  assert.equal(calls, 4, "cache-ul expiră după 60 s");
  const failing = createStorefrontOriginCheck({ resolve: async () => { throw new Error("db"); }, env: { STOREFRONT_DOMAIN_CORS: "on" } });
  assert.equal(await failing("https://atelier.ro"), false);
});
