// Editorul profesional de imagini AI: fără apeluri AI reale și fără bucketul R2.
// Clientul AI și stocarea sunt simulate; imaginile sunt generate local cu sharp.
// Rulare: npm run -s test:backend:file -- src/services/ai/productImageEditor.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import sharp from "sharp";
import { toFile } from "openai/uploads";

import {
  DEFAULT_IMAGE_EDIT_MODEL,
  finalKeyFor,
  TMP_PREFIX,
  buildImageEditPrompt,
  createProductImageEditor,
  imageEditApiParams,
  imageEditConfig,
  imageEditOptions,
  isOwnImageUrl,
  parseImageEditRequest,
  IMAGE_EDIT_OPERATIONS,
} from "./productImageEditor.js";
import { createProductImageEditRouter } from "../../routes/productImageEditRoutes.js";

const BASE = "https://cdn.artfest.test";
const ORIGINAL = `${BASE}/products/u1/original.jpg`;

async function photo(w = 3000, h = 2000) {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: 180, g: 90, b: 40 } } }).jpeg().toBuffer();
}

function fakeStorage() {
  const files = new Map();
  const calls = [];
  return {
    files,
    calls,
    async put({ key, body }) {
      calls.push(["put", key]);
      files.set(key, { body, lastModified: new Date() });
    },
    async copy({ from, to }) {
      calls.push(["copy", from, to]);
      files.set(to, { ...files.get(from) });
    },
    async remove(key) {
      calls.push(["remove", key]);
      files.delete(key);
    },
    async list(prefix) {
      return [...files.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, lastModified: v.lastModified }));
    },
    publicUrl: (key) => `${BASE}/${key}`,
  };
}

function fakeOpenai({ delayMs = 0, fail = null } = {}) {
  const calls = [];
  return {
    calls,
    images: {
      async edit(params, opts) {
        calls.push({ params, opts, inputBytes: (await params.image.arrayBuffer()).byteLength });
        await new Promise((r) => setTimeout(r, delayMs));
        if (fail) throw fail;
        const out = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "#ffffff" } }).webp().toBuffer();
        return { data: [{ b64_json: out.toString("base64") }], usage: { input_tokens: 1000, output_tokens: 1200 } };
      },
    },
  };
}

async function setup({ env = {}, openai = fakeOpenai(), now } = {}) {
  const storage = fakeStorage();
  const original = await photo();
  const fetchImpl = async (url) => ({ ok: true, headers: { get: () => String(original.length) }, arrayBuffer: async () => original.buffer.slice(original.byteOffset, original.byteOffset + original.length) });
  const editor = createProductImageEditor({ openai, storage, sharp, toFile, fetchImpl, config: imageEditConfig(env), publicBase: BASE, logger: { info() {}, warn() {}, error() {} }, ...(now ? { now } : {}) });
  return { editor, storage, openai };
}

const body = (extra = {}) => ({ imageUrl: ORIGINAL, operation: "catalog_white", format: "catalog", quality: "standard", requestId: "req-00000001", ...extra });

test("modelul: implicit gpt-image-2.6-sunburst, configurabil din backend (Flare fără rescriere); calitatea superioară oprită", () => {
  assert.equal(DEFAULT_IMAGE_EDIT_MODEL, "gpt-image-2.6-sunburst");
  assert.equal(imageEditConfig({}).model, "gpt-image-2.6-sunburst");
  assert.equal(imageEditConfig({ AI_IMAGE_EDIT_MODEL: "gpt-image-2.6-flare" }).model, "gpt-image-2.6-flare");
  const o = imageEditOptions(imageEditConfig({}));
  assert.deepEqual(o.operations.map((x) => x.key), ["catalog_white", "transparent", "studio", "light_clarity", "elegant_decor", "themed_decor", "promo", "custom"]);
  assert.ok(o.themes.some((t) => t.label === "Crăciun") && o.themes.some((t) => t.label === "Paște") && o.themes.some((t) => t.label === "Valentine's Day"));
  assert.deepEqual(o.formats.map((f) => f.key), ["original", "catalog", "post", "story", "landscape"]);
  assert.equal(o.qualities.find((q) => q.key === "premium").available, false);
  assert.equal(imageEditOptions(imageEditConfig({ AI_IMAGE_EDIT_TRANSPARENT: "0" })).operations.some((x) => x.key === "transparent"), false);
});

test("validarea cererii: stil, temă, instrucțiuni, calitate, identificator", () => {
  const c = imageEditConfig({});
  assert.throws(() => parseImageEditRequest(body({ operation: "x" }), c), (e) => e.code === "invalid_operation");
  assert.throws(() => parseImageEditRequest(body({ operation: "custom", instructions: "" }), c), (e) => e.code === "instructions_required");
  assert.throws(() => parseImageEditRequest(body({ operation: "themed_decor" }), c), (e) => e.code === "theme_required");
  assert.equal(parseImageEditRequest(body({ operation: "themed_decor", customTheme: "Ziua Îndrăgostiților" }), c).theme.label, "Ziua Îndrăgostiților");
  assert.throws(() => parseImageEditRequest(body({ quality: "premium" }), c), (e) => e.code === "premium_not_available" && e.status === 409);
  assert.equal(parseImageEditRequest(body({ quality: "premium" }), imageEditConfig({ AI_IMAGE_EDIT_PREMIUM_ENABLED: "1" })).qualityKey, "premium");
  assert.throws(() => parseImageEditRequest(body({ requestId: "x" }), c), (e) => e.code === "request_id_required");
});

test("promptul: regulile de fidelitate mereu la final; tema și instrucțiunile incluse; decorul nu atinge produsul", () => {
  const op = IMAGE_EDIT_OPERATIONS.themed_decor;
  const p = buildImageEditPrompt({ op, theme: { prompt: "Christmas (warm lights)" }, instructions: 'pune "brad" mare' });
  assert.match(p, /Christmas \(warm lights\)/);
  assert.match(p, /pune 'brad' mare/);
  for (const rule of [/exact shape/, /exact real colors/, /textures and materials/, /inscription/, /personalized element/, /handmade details/, /proportions/, /Do not add accessories/, /never touching/]) assert.match(p, rule);
  assert.ok(p.lastIndexOf("STRICT PRODUCT FIDELITY") > p.indexOf("Seller's additional instructions"));
});

test("parametrii API: dimensiuni personalizate doar pentru GPT-Image-2.5/2.6; transparent = fundal transparent; WebP", () => {
  const a = imageEditApiParams({ model: "gpt-image-2.6-sunburst", op: IMAGE_EDIT_OPERATIONS.catalog_white, formatKey: "story", qualityKey: "standard" });
  assert.deepEqual([a.size, a.quality, a.background, a.output_format], ["1008x1792", "medium", "opaque", "webp"]);
  assert.equal(imageEditApiParams({ model: "gpt-image-2", op: IMAGE_EDIT_OPERATIONS.catalog_white, formatKey: "story", qualityKey: "standard" }).size, "1024x1536");
  assert.equal(imageEditApiParams({ model: "gpt-image-2.6-flare", op: IMAGE_EDIT_OPERATIONS.transparent, formatKey: "original", qualityKey: "premium" }).background, "transparent");
  for (const [w, h] of [[1024, 1280], [1008, 1792]]) assert.ok(w % 16 === 0 && h % 16 === 0 && Math.max(w, h) / Math.min(w, h) <= 3 && w * h >= 655360);
});

test("doar fotografii din bucketul Artfest (fără URL-uri externe / interne)", () => {
  assert.equal(isOwnImageUrl(ORIGINAL, BASE), true);
  assert.equal(isOwnImageUrl("https://evil.test/a.jpg", BASE), false);
  assert.equal(isOwnImageUrl("http://cdn.artfest.test/a.jpg", BASE), false);
  assert.equal(isOwnImageUrl("http://169.254.169.254/latest", BASE), false);
});

test("generarea: un apel AI, intrarea redusă la max 2048 px, rezultat temporar WebP; originalul neatins", async () => {
  const { editor, storage, openai } = await setup();
  const r = await editor.edit("u1", body());
  assert.equal(openai.calls.length, 1);
  const call = openai.calls[0];
  assert.equal(call.params.model, "gpt-image-2.6-sunburst");
  assert.equal(call.opts.maxRetries, 0);
  const sent = await sharp(Buffer.from(await call.params.image.arrayBuffer())).metadata();
  assert.ok(Math.max(sent.width, sent.height) <= 2048);
  assert.ok(r.resultKey.startsWith(`${TMP_PREFIX}u1/`) && r.resultKey.endsWith(".webp"));
  assert.equal(r.resultUrl, `${BASE}/${r.resultKey}`);
  assert.equal(JSON.stringify(r).includes("b64"), false, "fără base64 în răspuns");
  assert.ok(storage.calls.every(([, key]) => key.startsWith("ai-edits/")), "nicio scriere / ștergere în afara ai-edits/");
  assert.ok(storage.calls.every(([kind, key]) => kind !== "remove" || key.startsWith("ai-edits/tmp/")), "originalele nu se șterg niciodată");
});

test("aceeași cerere (dublu-click / reîncercare) = un singur apel AI; un eșec permite o cerere nouă", async () => {
  const openai = fakeOpenai({ delayMs: 30 });
  const { editor } = await setup({ openai });
  const [a, b] = await Promise.all([editor.edit("u1", body()), editor.edit("u1", body())]);
  assert.equal(openai.calls.length, 1);
  assert.equal(a.resultKey, b.resultKey);
  const again = await editor.edit("u1", body());
  assert.deepEqual([again.repeated, openai.calls.length], [true, 1]);
  // regenerarea explicită = cerere nouă
  await editor.edit("u1", body({ requestId: "req-00000002" }));
  assert.equal(openai.calls.length, 2);
  const failing = await setup({ openai: fakeOpenai({ fail: new Error("timeout") }) });
  await assert.rejects(failing.editor.edit("u1", body()));
  await assert.rejects(failing.editor.edit("u1", body()));
  assert.equal(failing.openai.calls.length, 2, "după eșec cererea se poate relua");
});

test("o singură editare simultană per proces; coada plină -> refuz clar", async () => {
  const openai = fakeOpenai({ delayMs: 40 });
  const { editor } = await setup({ openai });
  let active = 0;
  let peak = 0;
  const edit = openai.images.edit;
  openai.images.edit = async (...a) => {
    active += 1;
    peak = Math.max(peak, active);
    try {
      return await edit(...a);
    } finally {
      active -= 1;
    }
  };
  const out = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => editor.edit("u1", body({ requestId: `req-par-000${i}` }))));
  assert.equal(peak, 1);
  assert.ok(out.some((o) => o.status === "rejected" && o.reason.code === "image_edit_busy"));
});

test("acceptare: copiere în locația permanentă + ștergerea temporarului; respingere; cheile altui furnizor refuzate", async () => {
  const { editor, storage } = await setup();
  const r = await editor.edit("u1", body());
  await assert.rejects(editor.accept("u2", { resultKey: r.resultKey }), (e) => e.code === "result_not_found");
  const a = await editor.accept("u1", { resultKey: r.resultKey });
  assert.equal(a.url, `${BASE}/${finalKeyFor("u1", r.resultKey)}`);
  assert.match(a.url, /\/products\/u1\/ai-edit-[^/]+\.webp$/, "aceeași regulă ca o fotografie încărcată (productImageUrls)");
  assert.equal(storage.files.has(r.resultKey), false);
  const r2 = await editor.edit("u1", body({ requestId: "req-00000003" }));
  assert.deepEqual(await editor.discard("u2", { resultKey: r2.resultKey }), { ok: true, removed: false });
  assert.deepEqual(await editor.discard("u1", { resultKey: r2.resultKey }), { ok: true, removed: true });
  assert.deepEqual(await editor.discard("u1", { resultKey: "products/u1/original.jpg" }), { ok: true, removed: false });
});

test("curățarea: doar rezultatele temporare mai vechi de 24 h", async () => {
  let t = Date.now();
  const { editor, storage } = await setup({ now: () => t });
  storage.files.set(`${TMP_PREFIX}u1/vechi.webp`, { lastModified: new Date(t - 25 * 3600e3) });
  storage.files.set(`${TMP_PREFIX}u1/nou.webp`, { lastModified: new Date(t - 3600e3) });
  storage.files.set("products/u1/ai-edit-acceptat.webp", { lastModified: new Date(t - 90 * 24 * 3600e3) });
  storage.files.set("products/u1/original.jpg", { lastModified: new Date(t - 90 * 24 * 3600e3) });
  await editor.sweep();
  assert.deepEqual([...storage.files.keys()].sort(), ["products/u1/ai-edit-acceptat.webp", "products/u1/original.jpg", `${TMP_PREFIX}u1/nou.webp`].sort());
});

/* ---------------- ruta: comutator, credite ---------------- */

async function call(app, path, payload) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": payload.requestId }, body: JSON.stringify(payload) });
    return { status: res.status, json: await res.json() };
  } finally {
    server.close();
  }
}

function appWith({ metering, openai }) {
  const app = express();
  app.use(express.json());
  const fakeUser = (req, _res, next) => ((req.user = { sub: "u1", role: "VENDOR" }), next());
  return setup({ openai }).then(({ editor }) => {
    app.use("/api/ai/product-image-edit", createProductImageEditRouter({ editor, metering, access: [fakeUser] }));
    return app;
  });
}

test("ruta: oprită fără AI_PRODUCT_IMAGE_EDITOR_ENABLED (503, fără apel AI)", async () => {
  const prev = process.env.AI_PRODUCT_IMAGE_EDITOR_ENABLED;
  delete process.env.AI_PRODUCT_IMAGE_EDITOR_ENABLED;
  try {
    const openai = fakeOpenai();
    const app = await appWith({ metering: (_q, _s, n) => n(), openai });
    const r = await call(app, "/api/ai/product-image-edit", body());
    assert.deepEqual([r.status, openai.calls.length], [503, 0]);
  } finally {
    if (prev === undefined) delete process.env.AI_PRODUCT_IMAGE_EDITOR_ENABLED;
    else process.env.AI_PRODUCT_IMAGE_EDITOR_ENABLED = prev;
  }
});

test("ruta: credite insuficiente -> 409 înainte de orice apel AI; cu credite -> rezultat", async () => {
  const prev = process.env.AI_PRODUCT_IMAGE_EDITOR_ENABLED;
  process.env.AI_PRODUCT_IMAGE_EDITOR_ENABLED = "1";
  try {
    const openai = fakeOpenai();
    const noCredits = (_q, res) => res.status(409).json({ error: "ai_credits_unavailable", reason: "insufficient" });
    const r = await call(await appWith({ metering: noCredits, openai }), "/api/ai/product-image-edit", body());
    assert.deepEqual([r.status, openai.calls.length], [409, 0]);
    let reserved = 0;
    const withCredits = (_q, _s, n) => ((reserved += 1), n());
    const ok = await call(await appWith({ metering: withCredits, openai }), "/api/ai/product-image-edit", body());
    assert.deepEqual([ok.status, ok.json.ok, reserved, openai.calls.length], [200, true, 1, 1]);
  } finally {
    if (prev === undefined) delete process.env.AI_PRODUCT_IMAGE_EDITOR_ENABLED;
    else process.env.AI_PRODUCT_IMAGE_EDITOR_ENABLED = prev;
  }
});

test("stocarea locală: acceptarea scrie doar fișiere noi ai-edit-*; nu poate suprascrie sau șterge originale", async () => {
  const os = await import("node:os");
  const fsp = await import("node:fs/promises");
  const path = await import("node:path");
  const { createLocalImageEditStorage } = await import("./productImageEditStorage.js");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "img-edit-test-"));
  try {
    const s = createLocalImageEditStorage({ dir, baseUrl: "http://localhost:5000/x" });
    await s.put({ key: `${TMP_PREFIX}u1/a.webp`, body: Buffer.from("x") });
    await assert.rejects(s.copy({ from: `${TMP_PREFIX}u1/a.webp`, to: "products/u1/original.jpg" }));
    await assert.rejects(s.remove("products/u1/original.jpg"));
    await s.copy({ from: `${TMP_PREFIX}u1/a.webp`, to: "products/u1/ai-edit-a.webp" });
    assert.equal((await s.list(TMP_PREFIX)).length, 1);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("comutatorul editorului: pornit doar local; pe serverele publicate oprit fără aprobare explicită; fluxurile vechi neatinse", async () => {
  const { isProductImageEditorEnabled, isAiImageEditingEnabled } = await import("../../middleware/aiImageEditingGate.js");
  assert.equal(isProductImageEditorEnabled({}), false);
  assert.equal(isProductImageEditorEnabled({ AI_PRODUCT_IMAGE_EDITOR_ENABLED: "1", NODE_ENV: "development" }), true);
  for (const deployed of [{ NODE_ENV: "production" }, { RENDER: "true" }, { RENDER_SERVICE_ID: "srv" }, { VERCEL: "1" }]) {
    assert.equal(isProductImageEditorEnabled({ AI_PRODUCT_IMAGE_EDITOR_ENABLED: "1", ...deployed }), false, JSON.stringify(deployed));
  }
  assert.equal(isProductImageEditorEnabled({ AI_PRODUCT_IMAGE_EDITOR_ENABLED: "1", NODE_ENV: "production", AI_PRODUCT_IMAGE_EDITOR_PRODUCTION: "approved" }), true);
  assert.equal(isAiImageEditingEnabled({ AI_PRODUCT_IMAGE_EDITOR_ENABLED: "1" }), false, "gpt-image-1 / imaginile homepage rămân oprite");
});
