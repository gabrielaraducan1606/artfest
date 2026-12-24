// Reținerea clienților proprii - partea din browser, fără rețea.
// Rulare: node --experimental-test-module-mocks --test src/utils/ownAttribution.test.js

import { mock, test } from "node:test";
import assert from "node:assert/strict";

mock.module("../lib/api.js", { namedExports: { api: async () => { throw new Error("rețea blocată în test"); } } });

const { createOwnAttributionSync, isArtfestAdLanding } = await import("./ownAttribution.js");
const { createReferralMemory } = await import("./referralMemory.js");

function setup({ consent = true, enabled = true, fail = false } = {}) {
  const state = { consent, fail, calls: [], fields: { referralCodes: [] } };
  const sync = createOwnAttributionSync({
    enabled,
    hasConsent: () => state.consent,
    getFields: () => state.fields,
    request: async (path, options) => {
      state.calls.push([options.method, path, options.body ? JSON.parse(options.body) : null]);
      if (state.fail) throw new Error("offline");
    },
  });
  return { state, sync };
}

test("fără consimțământ sau cu funcția oprită nu pleacă nicio cerere", async () => {
  for (const options of [{ consent: false }, { enabled: false }]) {
    const { state, sync } = setup(options);
    state.fields = { referralCodes: [{ code: "a", at: 1 }] };
    await sync.sync({ userId: "u" });
    assert.equal(state.calls.length, 0);
  }
});

test("un link -> o cerere; aceeași stare nu se retrimite; autentificarea retrimite; navigarea simplă nu trimite", async () => {
  const { state, sync } = setup();
  await sync.sync();
  assert.equal(state.calls.length, 0);
  state.fields = { referralCodes: [{ code: "a", at: 1 }] };
  await sync.sync();
  await sync.sync();
  assert.equal(state.calls.length, 1);
  await sync.sync({ userId: "u" });
  assert.deepEqual(state.calls[1], ["POST", "/api/attribution/touch", { referralCodes: [{ code: "a", at: 1 }] }]);
});

test("eroare de rețea -> reîncercare la următorul semnal, fără excepție", async () => {
  const { state, sync } = setup({ fail: true });
  state.fields = { referralCodes: [{ code: "a", at: 1 }] };
  assert.equal(await sync.sync(), false);
  state.fail = false;
  assert.equal(await sync.sync(), true);
});

test("consimțământ acordat mai târziu -> se trimite ce e în memorie; retras -> se șterge", async () => {
  const { state, sync } = setup({ consent: false });
  state.fields = { referralCodes: [{ code: "a", at: 1 }], artfestAdAt: 5 };
  await sync.sync();
  state.consent = true;
  await sync.handleConsent({ attribution: true }, {});
  await sync.handleConsent({ attribution: false }, {});
  assert.deepEqual(state.calls.map(([method]) => method), ["POST", "DELETE"]);
  assert.equal(state.calls[0][2].artfestAdAt, 5);
});

test("publicitatea Artfest = reclamă plătită fără ?ref=", () => {
  for (const s of ["?gclid=x", "?gbraid=x", "?ttclid=x", "?utm_source=tiktok&utm_medium=paid_social", "?utm_source=facebook&utm_medium=paid_social", "?utm_medium=CPC"]) assert.equal(isArtfestAdLanding(s), true, s);
  for (const s of ["", "?fbclid=x", "?utm_medium=email", "?gclid=x&ref=atelier", "?gclid="]) assert.equal(isArtfestAdLanding(s), false, s);
});

test("memoria: ordinea primei vizite se păstrează la re-vizitare și la refresh pe /checkout; reclama ajunge și ea", () => {
  const memory = createReferralMemory({ now: () => 1000, storage: null });
  memory.captureExplicit("atelier");
  memory.captureExplicit("influencer");
  memory.captureExplicit("atelier");
  memory.captureArtfestAd();
  const [own, influencer] = memory.getCheckoutFields().referralCodes;
  assert.equal(own.code, "atelier");
  assert.ok(own.firstAt < influencer.at && influencer.at < own.at);

  const reloaded = createReferralMemory({ now: () => 2000, storage: null });
  reloaded.captureFromSearch(memory.toCheckoutQuery());
  const fields = reloaded.getCheckoutFields();
  assert.equal(fields.artfestAdAt, 1000);
  assert.deepEqual(fields.referralCodes.map((c) => c.code), ["atelier", "influencer"]);
  assert.ok(fields.referralCodes[1].at < fields.referralCodes[0].at);
});
