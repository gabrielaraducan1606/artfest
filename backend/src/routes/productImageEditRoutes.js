// backend/src/routes/productImageEditRoutes.js
//
// „Editează cu AI” pentru fotografiile produselor (montat în aiRoutes la /api/ai/product-image-edit).
//   GET  /options   stilurile, temele, formatele, calitățile (costul în credite vine din /api/vendor/ai-credits)
//   POST /          o generare (taxată: rezervare înainte, debitare la succes, restituire la eșec);
//                   antetul Idempotency-Key = requestId (aceeași cerere nu se generează / debitează de două ori)
//   POST /accept    rezultatul confirmat de furnizor -> fișier permanent (originalul neatins)
//   POST /discard   rezultatul respins -> șters
// Oprit implicit prin AI_PRODUCT_IMAGE_EDITOR_ENABLED (503 fără AI); pe serverele publicate rămâne oprit.
// Simulare locală: AI_IMAGE_EDIT_MOCK=1 (refuzată pe serverele publicate) - fără OpenAI, fără bucketul R2.

import os from "node:os";
import path from "node:path";
import { Router, static as serveStatic } from "express";
import sharp from "sharp";
import { toFile } from "openai/uploads";

import { authRequired, enforceTokenVersion, requireRole } from "../api/auth.js";
import { isProductImageEditorEnabled, requireProductImageEditorEnabled } from "../middleware/aiImageEditingGate.js";
import { meterAiRoute } from "../services/ai/aiCreditMetering.js";
import { isDeployedEnv } from "../services/ai/aiCreditFlags.js";
import { IMAGE_EDIT_FEATURE, ImageEditError, createProductImageEditor, imageEditConfig } from "../services/ai/productImageEditor.js";
import { createLocalImageEditStorage, createR2ImageEditStorage } from "../services/ai/productImageEditStorage.js";

export function isImageEditMock(env = process.env) {
  return ["1", "true"].includes(String(env.AI_IMAGE_EDIT_MOCK ?? "").trim().toLowerCase()) && !isDeployedEnv(env);
}

/** Clientul AI simulat: o retușare locală (sharp) a fotografiei, la dimensiunea cerută. Fără rețea. */
export function createMockImageClient({ delayMs = 800 } = {}) {
  return {
    images: {
      async edit(params) {
        await new Promise((r) => setTimeout(r, delayMs));
        const input = Buffer.from(await params.image.arrayBuffer());
        const [w, h] = /^\d+x\d+$/.test(params.size) ? params.size.split("x").map(Number) : [1024, 1024];
        let img = sharp(input).resize({ width: w, height: h, fit: "contain", background: params.background === "transparent" ? { r: 0, g: 0, b: 0, alpha: 0 } : "#ffffff" });
        if (params.background !== "transparent") img = img.flatten({ background: "#ffffff" }).modulate({ brightness: 1.06, saturation: 1.02 });
        const out = await img.webp({ quality: 85 }).toBuffer();
        return { data: [{ b64_json: out.toString("base64") }], usage: { mock: true } };
      },
    },
  };
}

const sendError = (res, error, logger) => {
  if (error instanceof ImageEditError) return res.status(error.status).json({ ok: false, error: error.code, message: error.message });
  logger.error?.("[ai-image-edit]", error?.status || "", error?.message || error);
  const status = Number(error?.status);
  if (status === 400 && /safety|moderation|policy/i.test(String(error?.message))) {
    return res.status(422).json({ ok: false, error: "image_edit_rejected", message: "Serviciul AI a refuzat această editare. Încearcă alt stil sau alte instrucțiuni." });
  }
  return res.status(502).json({ ok: false, error: "image_edit_failed", message: "Editarea nu a reușit. Creditele rezervate au fost restituite." });
};

export function createProductImageEditRouter({ env = process.env, openaiClient = null, storage = null, editor = null, metering = null, logger = console, mockDir = null, access = null } = {}) {
  const router = Router();
  access = access || [authRequired, enforceTokenVersion, requireRole("VENDOR", "ADMIN")];
  const mock = isImageEditMock(env);
  const localDir = mockDir || path.join(os.tmpdir(), "artfest-ai-image-edits");
  let instance = editor;
  const getEditor = async () => {
    if (instance) return instance;
    const config = imageEditConfig(env);
    const store =
      storage || (mock ? createLocalImageEditStorage({ dir: localDir, baseUrl: `${env.API_PUBLIC_URL || "http://localhost:5000"}/api/ai/product-image-edit/mock-file` }) : await createR2ImageEditStorage());
    const client = openaiClient || (mock ? createMockImageClient() : (await import("../lib/openai.js")).openai);
    instance = createProductImageEditor({ openai: client, storage: store, sharp, toFile, config, publicBase: env.R2_PUBLIC_BASE_URL || "https://invalid.local", logger });
    return instance;
  };

  if (mock) router.use("/mock-file", serveStatic(localDir, { fallthrough: false, maxAge: 0 }));

  router.get("/options", ...access, async (_req, res) => {
    try {
      const e = await getEditor();
      res.json({ ok: true, ...e.options(), mock, enabled: isProductImageEditorEnabled() });
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  router.post(
    "/",
    ...access,
    requireProductImageEditorEnabled,
    // credite: tariful existent al îmbunătățirii imaginii (neschimbat); fără credite suficiente -> 409, fără apel
    metering || meterAiRoute(IMAGE_EDIT_FEATURE),
    async (req, res) => {
      try {
        const e = await getEditor();
        const out = await e.edit(req.user.sub, { ...(req.body || {}), requestId: req.body?.requestId || req.get("Idempotency-Key") });
        res.json(out);
      } catch (error) {
        sendError(res, error, logger);
      }
    }
  );

  router.post("/accept", ...access, requireProductImageEditorEnabled, async (req, res) => {
    try {
      const e = await getEditor();
      res.json(await e.accept(req.user.sub, req.body || {}));
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  router.post("/discard", ...access, async (req, res) => {
    try {
      const e = await getEditor();
      res.json(await e.discard(req.user.sub, req.body || {}));
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  return router;
}

export default createProductImageEditRouter();
