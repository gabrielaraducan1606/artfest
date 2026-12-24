import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DESIGN_DRAFT_TTL_MS,
  clearDesignDraft,
  designDraftKey,
  differsFromSaved,
  keepDesignDraft,
  previewConfigWithDesignDraft,
  readDesignDraft,
} from "./designDraftLocal.js";

const memory = () => {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), map };
};
const NOW = 1_800_000_000_000;
const config = { templateKey: "elegant", branding: { primaryColor: "#123456" }, navigation: [{ id: "x" }] };

test("designul experimental se păstrează local, per magazin, și se citește înapoi", () => {
  const storage = memory();
  assert.equal(keepDesignDraft("s1", { config, baseRevision: 3 }, { storage, now: NOW }), true);
  const draft = readDesignDraft("s1", { storage, now: NOW + 1000 });
  assert.deepEqual([draft.baseRevision, draft.config], [3, config]);
  assert.equal(readDesignDraft("s2", { storage, now: NOW }), null, "alt magazin");
  clearDesignDraft("s1", { storage });
  assert.equal(readDesignDraft("s1", { storage, now: NOW }), null);
});

test("copia expirată, stricată sau a altui magazin e ignorată și ștearsă", () => {
  const storage = memory();
  keepDesignDraft("s1", { config, baseRevision: 1 }, { storage, now: NOW });
  assert.equal(readDesignDraft("s1", { storage, now: NOW + DESIGN_DRAFT_TTL_MS + 1 }), null);
  assert.equal(storage.map.has(designDraftKey("s1")), false);
  storage.setItem(designDraftKey("s1"), "{nu e json");
  assert.equal(readDesignDraft("s1", { storage, now: NOW }), null);
  storage.setItem(designDraftKey("s1"), JSON.stringify({ v: 1, serviceId: "altul", savedAt: NOW, config }));
  assert.equal(readDesignDraft("s1", { storage, now: NOW }), null);
});

test("fără stocare disponibilă nu se aruncă erori (designul rămâne doar în pagină)", () => {
  const broken = { getItem: () => { throw new Error("blocat"); }, setItem: () => { throw new Error("plin"); }, removeItem: () => { throw new Error("x"); } };
  assert.equal(keepDesignDraft("s1", { config }, { storage: broken }), false);
  assert.equal(readDesignDraft("s1", { storage: broken }), null);
  assert.equal(keepDesignDraft("s1", { config }, { storage: null }), false);
  assert.equal(keepDesignDraft("s1", { config: { big: "x".repeat(300_000) } }, { storage: memory() }), false);
});

test("comparația cu ciorna salvată și previzualizarea completă păstrează meniul validat de server", () => {
  const draft = { config };
  assert.equal(differsFromSaved(draft, config), false);
  assert.equal(differsFromSaved(draft, { ...config, templateKey: "creativ" }), true);
  const server = { ...config, branding: { primaryColor: "#000000" }, navigation: [] };
  const shown = previewConfigWithDesignDraft(server, draft);
  assert.deepEqual([shown.branding.primaryColor, shown.navigation], ["#123456", []]);
  assert.equal(previewConfigWithDesignDraft(server, null), server);
});

test("copia locală se folosește doar dacă are forma unei configurații valide (șablon existent, aceeași schemă)", async () => {
  const { isUsableDesignConfig } = await import("./designDraftLocal.js");
  const { createDefaultConfig, TEMPLATES, CONFIG_SCHEMA_VERSION } = await import("../../../../backend/src/lib/storeBuilder/catalog.js");
  const ctx = { templates: TEMPLATES, schemaVersion: CONFIG_SCHEMA_VERSION };
  const good = createDefaultConfig("elegant");
  assert.equal(isUsableDesignConfig(good, ctx), true);
  for (const bad of [null, [], { ...good, schemaVersion: 99 }, { ...good, templateKey: "inexistent" }, { ...good, sections: "x" }, { ...good, sections: [{ id: 1 }] }, { ...good, footer: null }, { ...good, navigation: {} }]) {
    assert.equal(isUsableDesignConfig(bad, ctx), false, JSON.stringify(bad)?.slice(0, 60));
  }
});
