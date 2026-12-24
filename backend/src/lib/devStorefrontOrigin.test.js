import { test } from "node:test";
import assert from "node:assert/strict";
import { isDevStorefrontOrigin } from "./devStorefrontOrigin.js";

const allowedOrigins = ["http://localhost:5173"];

test("dezvoltare: subdomeniul *.localhost al aplicației locale e acceptat; altceva nu", () => {
  const dev = { NODE_ENV: "development" };
  assert.equal(isDevStorefrontOrigin("http://atelier-a-test.ro.localhost:5173", { allowedOrigins, env: dev }), true);
  assert.equal(isDevStorefrontOrigin("http://atelier-a-test.ro.localhost:5174", { allowedOrigins, env: dev }), false, "alt port");
  assert.equal(isDevStorefrontOrigin("https://atelier-a-test.ro.localhost:5173", { allowedOrigins, env: dev }), false, "doar http local");
  assert.equal(isDevStorefrontOrigin("http://atelier-a-test.ro:5173", { allowedOrigins, env: dev }), false);
  assert.equal(isDevStorefrontOrigin("http://localhost.evil.ro:5173", { allowedOrigins, env: dev }), false);
  assert.equal(isDevStorefrontOrigin("http://x.localhost:5173", { allowedOrigins: [], env: dev }), false, "fără aplicația locală permisă");
});

test("producție: niciodată", () => {
  assert.equal(isDevStorefrontOrigin("http://atelier-a-test.ro.localhost:5173", { allowedOrigins, env: { NODE_ENV: "production" } }), false);
});
