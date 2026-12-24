// backend/src/services/ai/productImageEditor.js
//
// Editorul profesional de imagini pentru fotografiile produselor („Editează cu AI”).
//
// Reutilizează infrastructura existentă:
//   - OpenAI images.edit (SDK-ul existent; modelul se alege din backend: AI_IMAGE_EDIT_MODEL,
//     implicit gpt-image-2.6-sunburst; Flare se poate evalua fără rescriere);
//   - creditele: ruta e taxată prin meterAiRoute (rezervare înainte, debitare la succes, restituire la eșec);
//   - stocarea: bucketul R2 existent (adaptorul din productImageEditStorage.js).
//
// Reguli:
//   - fotografia originală NU se modifică și NU se șterge: rezultatul e un fișier NOU, temporar, până la
//     confirmarea furnizorului („Adaugă în galerie”); respins = șters;
//   - fidelitatea produsului: promptul cere păstrarea formei, culorilor, texturii, inscripțiilor, elementelor
//     personalizate, detaliilor handmade și proporțiilor; decorul nu atinge produsul și nu poate fi confundat cu
//     ceva inclus în vânzare;
//   - o cerere = o generare: aceeași cheie de cerere (requestId) nu pornește un al doilea apel și nu debitează
//     de două ori; regenerarea e o cerere nouă, pornită explicit de furnizor;
//   - Render 512 MB: o singură editare simultană per proces (configurabil), imaginea de intrare redusă la max
//     2048 px, rezultatul comprimat WebP, fără base64 în răspuns.

import crypto from "node:crypto";

export const DEFAULT_IMAGE_EDIT_MODEL = "gpt-image-2.6-sunburst";
export const IMAGE_EDIT_FEATURE = "product_image_enhance"; // tariful existent (5 credite), neschimbat
export const MAX_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_INPUT_EDGE = 2048;
export const TMP_PREFIX = "ai-edits/tmp/";
// rezultatul acceptat intră în folderul de produse al aceluiași utilizator (aceeași regulă ca o fotografie
// încărcată: lib/productImageUrls.js), cu prefixul ai-edit- în nume (trasabil)
export const finalKeyFor = (ownerId, tmpKey) => `products/${ownerId}/ai-edit-${String(tmpKey).split("/").pop()}`;
export const TMP_TTL_MS = 24 * 60 * 60 * 1000;
const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_INSTRUCTIONS = 400;

/* ---------------- operațiuni, teme, formate ---------------- */

export const IMAGE_EDIT_OPERATIONS = Object.freeze({
  catalog_white: {
    label: "Fundal alb de catalog",
    decor: false,
    prompt:
      "Replace ONLY the background with a clean, uniform pure white (#FFFFFF) catalog background with a soft, natural contact shadow under the product. Center the product with even margins.",
  },
  transparent: {
    label: "Fundal transparent",
    decor: false,
    transparent: true,
    prompt: "Remove the background completely and keep ONLY the product, with clean, precise edges. No shadow, no added elements.",
  },
  studio: {
    label: "Fotografie de studio",
    decor: false,
    prompt:
      "Turn the photo into a professional studio product photograph: a neutral seamless studio backdrop (light grey or soft beige), soft diffused studio lighting and a gentle realistic shadow.",
  },
  light_clarity: {
    label: "Lumină și claritate",
    decor: false,
    prompt:
      "Keep the original background and composition. Only correct exposure, white balance and contrast, reduce noise and improve sharpness, like a careful Lightroom retouch. Do not restage anything.",
  },
  elegant_decor: {
    label: "Decor elegant",
    decor: true,
    prompt:
      "Place the product in an elegant, refined lifestyle setting (for example a marble or light wood surface with soft daylight and a softly blurred interior background).",
  },
  themed_decor: {
    label: "Decor tematic",
    decor: true,
    needsTheme: true,
    prompt: "Place the product in a tasteful seasonal setting for the theme: {theme}.",
  },
  promo: {
    label: "Imagine pentru promovare",
    decor: true,
    prompt:
      "Create an eye-catching promotional product image for social media: attractive, clean composition with generous empty space around the product for text added later. Do NOT write any text in the image.",
  },
  custom: {
    label: "Instrucțiuni personalizate",
    decor: true,
    needsInstructions: true,
    prompt: "Apply the seller's instructions.",
  },
});

export const IMAGE_EDIT_THEMES = Object.freeze([
  { key: "craciun", label: "Crăciun", prompt: "Christmas (warm lights, subtle fir branches in the background)" },
  { key: "paste", label: "Paște", prompt: "Easter (spring pastel tones, soft daylight)" },
  { key: "valentines", label: "Valentine's Day", prompt: "Valentine's Day (soft romantic red and pink tones)" },
  { key: "primavara", label: "Primăvară", prompt: "spring (fresh flowers in the background, bright daylight)" },
  { key: "vara", label: "Vară", prompt: "summer (bright natural light, airy atmosphere)" },
  { key: "toamna", label: "Toamnă", prompt: "autumn (warm tones, leaves in the background)" },
  { key: "aniversare", label: "Aniversare", prompt: "birthday celebration (festive but tasteful, confetti only in the background)" },
  { key: "nunta", label: "Nuntă", prompt: "wedding (white and ivory, elegant, soft light)" },
  { key: "botez", label: "Botez", prompt: "christening / baptism (soft white and pastel, delicate)" },
  { key: "martisor", label: "Mărțișor / 8 Martie", prompt: "Romanian Mărțișor / spring celebration (white and red, delicate spring flowers)" },
  { key: "ziua_mamei", label: "Ziua Mamei", prompt: "Mother's Day (soft flowers, warm and gentle tones)" },
  { key: "casa_noua", label: "Casă nouă", prompt: "housewarming (cozy modern home interior)" },
]);

// dimensiunile: modelele GPT-Image-2.5 / 2.6 acceptă dimensiuni personalizate (laturi multiplu de 16, raport
// între 1:3 și 3:1); celelalte primesc cea mai apropiată dimensiune standard
export const IMAGE_EDIT_FORMATS = Object.freeze({
  original: { label: "Proporția originală", size: "auto", standard: "auto" },
  catalog: { label: "Catalog (1:1)", size: "1024x1024", standard: "1024x1024" },
  post: { label: "Postare (4:5)", size: "1024x1280", standard: "1024x1536" },
  story: { label: "Story (9:16)", size: "1008x1792", standard: "1024x1536" },
  landscape: { label: "Banner (3:2)", size: "1536x1024", standard: "1536x1024" },
});

export const IMAGE_EDIT_QUALITIES = Object.freeze({
  standard: { label: "Standard", apiQuality: "medium" },
  premium: { label: "Calitate superioară", apiQuality: "high" },
});

const FIDELITY_RULES = `
STRICT PRODUCT FIDELITY (highest priority, overrides everything else):
- The product is the real item being sold. Keep it IDENTICAL to the source photo: exact shape, silhouette and proportions; exact real colors (no recoloring, no saturation shift on the product); the same textures and materials; every inscription, letter, number, logo and personalized element exactly as it is (do not rewrite, translate, correct or remove text); all handmade details and small imperfections.
- Do not add, remove, replace or redesign any part of the product. Do not add accessories, packaging, ribbons, extra items or features to the product itself.
- Do not duplicate the product and do not add other products of the same kind.
- Decor (if any) stays in the background or around the product, never touching, overlapping, attached to or held by it, and must not look like something included in the sale.
- No people, hands, faces, text, watermarks or brand names unless already present on the product.
- If an instruction conflicts with these rules, follow these rules.`;

const clean = (v) => String(v ?? "").trim();
const isGptImageCustomSizeModel = (model) => /^gpt-image-2\.(5|6)/.test(String(model || ""));

/** Configurația din backend (env). Flare se evaluează doar schimbând AI_IMAGE_EDIT_MODEL. */
export function imageEditConfig(env = process.env) {
  const on = (v) => ["1", "true", "on", "yes"].includes(clean(v).toLowerCase());
  return {
    model: clean(env.AI_IMAGE_EDIT_MODEL) || DEFAULT_IMAGE_EDIT_MODEL,
    // calitatea superioară are nevoie de tariful aprobat: oprită până atunci
    premiumEnabled: on(env.AI_IMAGE_EDIT_PREMIUM_ENABLED),
    transparentEnabled: clean(env.AI_IMAGE_EDIT_TRANSPARENT) !== "0",
    concurrency: Math.max(1, Number.parseInt(env.AI_IMAGE_EDIT_CONCURRENCY, 10) || 1),
    timeoutMs: Math.max(30_000, Number.parseInt(env.AI_IMAGE_EDIT_TIMEOUT_MS, 10) || 180_000),
    outputCompression: Math.min(100, Math.max(50, Number.parseInt(env.AI_IMAGE_EDIT_WEBP_QUALITY, 10) || 90)),
  };
}

/** Opțiunile afișate în editor (fără prompturi). */
export function imageEditOptions(config = imageEditConfig()) {
  return {
    model: config.model,
    operations: Object.entries(IMAGE_EDIT_OPERATIONS)
      .filter(([key, op]) => !(op.transparent && !config.transparentEnabled))
      .map(([key, op]) => ({ key, label: op.label, decor: op.decor, needsTheme: !!op.needsTheme, needsInstructions: !!op.needsInstructions })),
    themes: IMAGE_EDIT_THEMES.map(({ key, label }) => ({ key, label })),
    formats: Object.entries(IMAGE_EDIT_FORMATS).map(([key, f]) => ({ key, label: f.label })),
    qualities: Object.entries(IMAGE_EDIT_QUALITIES).map(([key, q]) => ({ key, label: q.label, available: key === "standard" || config.premiumEnabled })),
  };
}

export class ImageEditError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Cererea furnizorului -> parametri validați (aruncă ImageEditError). */
export function parseImageEditRequest(body = {}, config = imageEditConfig()) {
  const operationKey = clean(body.operation);
  const op = IMAGE_EDIT_OPERATIONS[operationKey];
  if (!op || (op.transparent && !config.transparentEnabled)) throw new ImageEditError(400, "invalid_operation", "Alege un stil de editare.");
  const formatKey = clean(body.format) || "original";
  if (!IMAGE_EDIT_FORMATS[formatKey]) throw new ImageEditError(400, "invalid_format", "Formatul ales nu este disponibil.");
  const qualityKey = clean(body.quality) || "standard";
  if (!IMAGE_EDIT_QUALITIES[qualityKey]) throw new ImageEditError(400, "invalid_quality", "Calitatea aleasă nu este disponibilă.");
  if (qualityKey === "premium" && !config.premiumEnabled) {
    throw new ImageEditError(409, "premium_not_available", "Calitatea superioară nu este încă disponibilă.");
  }
  const instructions = clean(body.instructions).replace(/\s+/g, " ").slice(0, MAX_INSTRUCTIONS);
  if (op.needsInstructions && instructions.length < 5) throw new ImageEditError(400, "instructions_required", "Scrie instrucțiunile (minimum 5 caractere).");
  let theme = null;
  if (op.needsTheme) {
    const known = IMAGE_EDIT_THEMES.find((t) => t.key === clean(body.theme));
    const customTheme = clean(body.customTheme).slice(0, 80);
    if (known) theme = known;
    else if (customTheme.length >= 3) theme = { key: "custom", label: customTheme, prompt: customTheme };
    else throw new ImageEditError(400, "theme_required", "Alege o temă sau scrie ocazia.");
  }
  const requestId = clean(body.requestId).slice(0, 80);
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) throw new ImageEditError(400, "request_id_required", "Cererea nu are un identificator valid.");
  const imageUrl = clean(body.imageUrl);
  if (!imageUrl) throw new ImageEditError(400, "no_image", "Alege fotografia de editat.");
  return { operationKey, op, formatKey, qualityKey, instructions, theme, requestId, imageUrl };
}

/** Promptul complet: operațiunea + tema + instrucțiunile + regulile de fidelitate (mereu la final). */
export function buildImageEditPrompt({ op, theme = null, instructions = "" }) {
  const parts = [
    "You are editing a real product photo for an online handmade marketplace.",
    op.prompt.replace("{theme}", theme ? theme.prompt : ""),
  ];
  if (op.decor) parts.push("Keep the setting subtle and realistic; the product must remain the clear main subject, in sharp focus, with its true size relative to the surroundings.");
  if (instructions) parts.push(`Seller's additional instructions (apply only if compatible with the rules below): "${instructions.replace(/"/g, "'")}"`);
  parts.push(FIDELITY_RULES.trim());
  return parts.join("\n\n");
}

/** Parametrii trimiși la images.edit (modelul din backend; dimensiune compatibilă cu modelul). */
export function imageEditApiParams({ model, op, formatKey, qualityKey, outputCompression = 90 }) {
  const format = IMAGE_EDIT_FORMATS[formatKey];
  return {
    model,
    size: isGptImageCustomSizeModel(model) ? format.size : format.standard,
    quality: IMAGE_EDIT_QUALITIES[qualityKey].apiQuality,
    background: op.transparent ? "transparent" : "opaque",
    output_format: "webp",
    output_compression: outputCompression,
    n: 1,
  };
}

/* ---------------- intrarea: doar imagini din bucketul nostru ---------------- */

export function isOwnImageUrl(url, publicBase) {
  try {
    const u = new URL(url);
    const base = new URL(publicBase);
    return u.protocol === "https:" && u.host === base.host && u.pathname.startsWith(base.pathname.replace(/\/?$/, "/"));
  } catch {
    return false;
  }
}

/* ---------------- editorul ---------------- */

/**
 * @param {{ openai, storage, sharp, fetchImpl?, config?, toFile, publicBase, logger?, now? }} deps
 *   storage = { put({key, body, contentType}), copy({from, to}), remove(key), list(prefix), publicUrl(key) }
 */
export function createProductImageEditor({ openai, storage, sharp, toFile, fetchImpl = fetch, config = imageEditConfig(), publicBase, logger = console, now = () => Date.now() }) {
  const jobs = new Map(); // `${ownerId}:${requestId}` -> { promise, at }
  let running = 0;
  const waiting = [];
  let lastSweep = 0;

  const acquire = () =>
    new Promise((resolve, reject) => {
      if (running < config.concurrency) {
        running += 1;
        return resolve();
      }
      if (waiting.length >= 4) return reject(new ImageEditError(429, "image_edit_busy", "Sunt multe editări în curs. Încearcă din nou peste un minut."));
      waiting.push(resolve);
    });
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running = Math.max(0, running - 1);
  };

  async function loadInput(imageUrl) {
    if (!isOwnImageUrl(imageUrl, publicBase)) throw new ImageEditError(400, "image_not_allowed", "Se pot edita doar fotografiile încărcate pe Artfest.");
    const response = await fetchImpl(imageUrl);
    if (!response.ok) throw new ImageEditError(422, "image_unavailable", "Nu am putut citi fotografia.");
    const declared = Number(response.headers?.get?.("content-length")) || 0;
    if (declared > MAX_INPUT_BYTES) throw new ImageEditError(413, "image_too_large", "Fotografia este prea mare pentru editare.");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_INPUT_BYTES) throw new ImageEditError(413, "image_too_large", "Fotografia este prea mare pentru editare.");
    // max 2048 px pe latura lungă, JPEG de calitate (mai puțini tokeni de intrare, memorie mică)
    let prepared;
    try {
      prepared = await sharp(buffer, { failOn: "none", limitInputPixels: 40_000_000 })
        .rotate()
        .resize({ width: MAX_INPUT_EDGE, height: MAX_INPUT_EDGE, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 92, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
    } catch {
      throw new ImageEditError(415, "image_unsupported", "Formatul fotografiei nu poate fi editat.");
    }
    return prepared;
  }

  async function sweep() {
    if (now() - lastSweep < 60 * 60 * 1000) return;
    lastSweep = now();
    try {
      const items = await storage.list(TMP_PREFIX);
      const old = items.filter((o) => o.lastModified && now() - new Date(o.lastModified).getTime() > TMP_TTL_MS);
      for (const o of old.slice(0, 200)) await storage.remove(o.key);
      if (old.length) logger.info?.(`[ai-image-edit] curățate ${Math.min(old.length, 200)} rezultate temporare vechi`);
    } catch (e) {
      logger.warn?.("[ai-image-edit] curățare:", e?.message || e);
    }
  }

  async function runEdit(ownerId, req) {
    const input = await loadInput(req.imageUrl);
    const prompt = buildImageEditPrompt(req);
    const params = imageEditApiParams({ model: config.model, op: req.op, formatKey: req.formatKey, qualityKey: req.qualityKey, outputCompression: config.outputCompression });
    const file = await toFile(input.data, "produs.jpg", { type: "image/jpeg" });
    const started = now();
    const result = await openai.images.edit({ ...params, image: file, prompt }, { timeout: config.timeoutMs, maxRetries: 0 });
    const b64 = result?.data?.[0]?.b64_json;
    if (!b64) throw new ImageEditError(502, "no_image_generated", "Serviciul AI nu a returnat imaginea.");
    let out = Buffer.from(b64, "base64");
    // verificare + metadate; reîncodare doar dacă modelul a întors alt format
    const meta = await sharp(out, { failOn: "none" }).metadata();
    if (meta.format !== "webp") out = await sharp(out, { failOn: "none" }).webp({ quality: config.outputCompression, alphaQuality: 100 }).toBuffer();
    const key = `${TMP_PREFIX}${ownerId}/${req.requestId}-${crypto.randomUUID().slice(0, 8)}.webp`;
    await storage.put({ key, body: out, contentType: "image/webp" });
    return {
      ok: true,
      requestId: req.requestId,
      resultKey: key,
      resultUrl: storage.publicUrl(key),
      width: meta.width || null,
      height: meta.height || null,
      bytes: out.length,
      model: config.model,
      operation: req.operationKey,
      format: req.formatKey,
      quality: req.qualityKey,
      decor: req.op.decor,
      transparent: !!req.op.transparent,
      usage: result?.usage || null,
      durationMs: now() - started,
    };
  }

  /** O generare per requestId: repetarea cererii întoarce același rezultat (fără al doilea apel / debit). */
  async function edit(ownerId, body) {
    const req = parseImageEditRequest(body, config);
    const id = `${ownerId}:${req.requestId}`;
    for (const [k, j] of jobs) if (now() - j.at > JOB_TTL_MS) jobs.delete(k);
    const existing = jobs.get(id);
    if (existing) return { ...(await existing.promise), repeated: true };
    const promise = (async () => {
      await acquire();
      try {
        return await runEdit(String(ownerId), req);
      } finally {
        release();
      }
    })();
    jobs.set(id, { promise, at: now() });
    promise.catch(() => jobs.delete(id)); // un eșec se poate reîncerca (rezervarea a fost restituită)
    sweep();
    return promise;
  }

  const ownTmpKey = (ownerId, key) => typeof key === "string" && key.startsWith(`${TMP_PREFIX}${ownerId}/`) && !key.includes("..");

  /** „Adaugă în galerie”: copiază rezultatul într-o locație permanentă; originalul rămâne neatins. */
  async function accept(ownerId, { resultKey }) {
    if (!ownTmpKey(String(ownerId), resultKey)) throw new ImageEditError(404, "result_not_found", "Rezultatul nu mai există. Generează din nou.");
    const finalKey = finalKeyFor(ownerId, resultKey);
    await storage.copy({ from: resultKey, to: finalKey });
    await storage.remove(resultKey).catch(() => {});
    return { ok: true, url: storage.publicUrl(finalKey), key: finalKey };
  }

  /** „Respinge”: șterge doar rezultatul temporar al acestui furnizor. */
  async function discard(ownerId, { resultKey }) {
    if (!ownTmpKey(String(ownerId), resultKey)) return { ok: true, removed: false };
    await storage.remove(resultKey).catch(() => {});
    return { ok: true, removed: true };
  }

  return { edit, accept, discard, sweep, options: () => imageEditOptions(config), config };
}
