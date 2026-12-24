// Regula unică a dreptului de publicare a magazinului independent (fără bază de date, fără rețea).
// Rulare: node --test src/services/storeBuilder/publishRight.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { ownStorePublishRight, showPlatformCredit, whiteLabelRight } from "./publishRight.js";
import { storeBuilderConfig } from "../../config/storeBuilder.js";

const DEV = "postgresql://u:p@ep-damp-dust-ahv3dwxi-pooler.c-3.us-east-1.aws.neon.tech/neondb";
const PROD = "postgresql://u:p@ep-green-star-abc123-pooler.c-3.us-east-1.aws.neon.tech/neondb";
const TEMP = "postgresql://postgres@127.0.0.1:55443/domains_test";
const OTHER = "postgresql://u:p@db.necunoscut.example.com/app";

const ENVS = {
  localDev: { NODE_ENV: "development", DATABASE_URL: DEV, DIRECT_URL: DEV.replace("-pooler", "") },
  localTemp: { NODE_ENV: "test", DATABASE_URL: TEMP },
  localProdDb: { NODE_ENV: "development", DATABASE_URL: PROD },
  localDevPoolerProdDirect: { NODE_ENV: "development", DATABASE_URL: DEV, DIRECT_URL: PROD },
  unknownDb: { NODE_ENV: "development", DATABASE_URL: OTHER },
  noDb: { NODE_ENV: "development" },
  production: { NODE_ENV: "production", DATABASE_URL: PROD },
  productionDevDb: { NODE_ENV: "production", DATABASE_URL: DEV },
  renderDev: { NODE_ENV: "development", DATABASE_URL: DEV, RENDER: "true" },
};
const LOCAL = ["localDev", "localTemp"];
const NOT_LOCAL = Object.keys(ENVS).filter((k) => !LOCAL.includes(k));

const RIGHTS = {
  basic: { isPaidPlan: false, inGrace: false, canPublishOwnStore: false },
  expired: { isPaidPlan: false, inGrace: false, canPublishOwnStore: false }, // după grație = Basic
  pro: { isPaidPlan: true, inGrace: false, canPublishOwnStore: false },
  business: { isPaidPlan: true, inGrace: false, canPublishOwnStore: false },
  proGrace: { isPaidPlan: true, inGrace: true, canPublishOwnStore: false },
  proWithCapability: { isPaidPlan: true, inGrace: false, canPublishOwnStore: true },
};
const env = (name, publish) => ({ STORE_BUILDER_ENABLED: "true", ...ENVS[name], ...(publish === undefined ? {} : { STORE_BUILDER_PUBLISH_ENABLED: publish }) });

test("local cu baza DEV / baza temporară: Pro, Business și grația pot publica implicit (test local); Basic și expirat nu", () => {
  for (const name of LOCAL) {
    for (const plan of ["pro", "business", "proGrace"]) {
      assert.deepEqual(ownStorePublishRight(RIGHTS[plan], env(name)), { canPublish: true, reason: null, source: "local_test", inGrace: plan === "proGrace" }, `${name}/${plan}`);
    }
    for (const plan of ["basic", "expired"]) {
      assert.deepEqual(ownStorePublishRight(RIGHTS[plan], env(name)), { canPublish: false, reason: "plan_required", source: null, inGrace: false }, `${name}/${plan}`);
    }
    // dreptul real din plan are prioritate (sursa „plan”, ca în producție)
    assert.equal(ownStorePublishRight(RIGHTS.proWithCapability, env(name)).source, "plan");
  }
});

test("producție, bază de producție, bază necunoscută, server publicat: NICIUN drept nou; nici cu STORE_BUILDER_PUBLISH_ENABLED=true", () => {
  for (const name of NOT_LOCAL) {
    for (const publish of [undefined, "true"]) {
      for (const plan of ["pro", "business", "proGrace"]) {
        assert.deepEqual(ownStorePublishRight(RIGHTS[plan], env(name, publish)), { canPublish: false, reason: "not_launched", source: null, inGrace: plan === "proGrace" }, `${name}/${publish}/${plan}`);
      }
      assert.equal(ownStorePublishRight(RIGHTS.basic, env(name, publish)).reason, "plan_required");
    }
    assert.equal(storeBuilderConfig(env(name)).publishEnabled, false, `${name}: nesetată => oprită`);
    assert.equal(storeBuilderConfig(env(name)).localTest, false, name);
  }
});

test("producție: comportamentul existent rămâne — publicare doar cu variabila =true ȘI dreptul ownStorefront din plan", () => {
  assert.deepEqual(ownStorePublishRight(RIGHTS.proWithCapability, env("production", "true")), { canPublish: true, reason: null, source: "plan", inGrace: false });
  assert.equal(ownStorePublishRight(RIGHTS.proWithCapability, env("production")).canPublish, false, "nesetată => oprită");
  assert.equal(ownStorePublishRight(RIGHTS.basic, env("production", "true")).canPublish, false);
});

test("dezactivarea explicită e respectată mereu (și local); Store Builder oprit => fără publicare", () => {
  for (const off of ["false", "0", "off", "no", "FALSE", " false "]) {
    for (const name of [...LOCAL, "production"]) {
      assert.deepEqual(ownStorePublishRight(RIGHTS.proWithCapability, env(name, off)), { canPublish: false, reason: "not_launched", source: null, inGrace: false }, `${name}/${off}`);
    }
  }
  assert.equal(ownStorePublishRight(RIGHTS.pro, env("localDev", "")).canPublish, true, "gol = nesetat");
  assert.equal(ownStorePublishRight(RIGHTS.pro, { ...env("localDev"), STORE_BUILDER_ENABLED: "false" }).canPublish, false);
  assert.equal(ownStorePublishRight(RIGHTS.pro, { ...ENVS.localDev }).canPublish, false, "STORE_BUILDER_ENABLED nesetat");
});

/* ---------- mențiunea Artfest din subsol (decizie 2026-12-24) ---------- */

test("mențiunea Artfest: niciuna la Pro / Business plătit (inclusiv grație); „Creat cu Artfest” doar fără plan plătit", () => {
  for (const envKey of Object.keys(ENVS)) {
    const env = ENVS[envKey];
    for (const planCode of ["pro", "business", "business_legacy_29900"]) {
      assert.deepEqual(whiteLabelRight({ isPaidPlan: true, inGrace: false, planCode }, env), { canHide: true, source: "plan" }, `${planCode} ${envKey}`);
      assert.equal(whiteLabelRight({ isPaidPlan: true, inGrace: true, planCode }, env).canHide, true);
    }
    assert.deepEqual(whiteLabelRight({ isPaidPlan: false, planCode: "business" }, env), { canHide: false, source: null }, `expirat ${envKey}`);
    assert.equal(whiteLabelRight(null, env).canHide, false);
  }
  assert.equal(showPlatformCredit(true), false);
  assert.equal(showPlatformCredit(true, { footer: {} }), false, "configurația nu mai contează");
  assert.equal(showPlatformCredit(false, { footer: { hidePlatformCredit: true } }), true, "fără plan plătit (ex. după downgrade) -> mențiunea revine");
  assert.equal(showPlatformCredit(undefined), true);
});
