// backend/src/services/ai/productImageEditStorage.js
//
// Stocarea rezultatelor editorului de imagini AI.
//   - r2:    bucketul existent (r2Client + buildPublicUrl din r2Storage.js); rezultatele temporare stau sub
//            ai-edits/tmp/, cele acceptate sub ai-edits/final/. Fotografiile originale nu sunt atinse
//            (alte prefixe; ștergerea e permisă doar sub ai-edits/).
//   - local: doar pentru simularea locală (AI_IMAGE_EDIT_MOCK=1): fișiere pe disc, servite de backend;
//            nimic nu ajunge în bucketul comun cu producția.

import fs from "node:fs/promises";
import path from "node:path";

const SAFE_PREFIX = "ai-edits/";
const assertSafe = (key) => {
  if (typeof key !== "string" || !key.startsWith(SAFE_PREFIX) || key.includes("..")) throw new Error("ai_image_edit_storage_key");
};
// destinația unei acceptări: doar fișiere NOI ai-edit-* în folderul de produse (nu se suprascrie un original)
const assertFinal = (key) => {
  if (typeof key !== "string" || !/^products\/[^/]+\/ai-edit-[A-Za-z0-9_.-]+\.webp$/.test(key) || key.includes("..")) throw new Error("ai_image_edit_storage_key");
};

export async function createR2ImageEditStorage() {
  const { r2Client, buildPublicUrl } = await import("../r2Storage.js");
  const { PutObjectCommand, CopyObjectCommand, DeleteObjectCommand, ListObjectsV2Command } = await import("@aws-sdk/client-s3");
  const Bucket = process.env.R2_BUCKET_NAME;
  return {
    kind: "r2",
    async put({ key, body, contentType }) {
      assertSafe(key);
      await r2Client.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType, CacheControl: "public, max-age=31536000, immutable" }));
    },
    async copy({ from, to }) {
      assertSafe(from);
      assertFinal(to);
      await r2Client.send(new CopyObjectCommand({ Bucket, Key: to, CopySource: `${Bucket}/${from}` }));
    },
    async remove(key) {
      assertSafe(key);
      await r2Client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
    async list(prefix) {
      assertSafe(prefix);
      const out = await r2Client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, MaxKeys: 500 }));
      return (out.Contents || []).map((o) => ({ key: o.Key, lastModified: o.LastModified, size: o.Size }));
    },
    publicUrl: (key) => buildPublicUrl(key),
  };
}

/** Simularea locală: fișiere în `dir`, servite la `${baseUrl}/<key>`. */
export function createLocalImageEditStorage({ dir, baseUrl }) {
  const fileOf = (key) => {
    assertSafe(key);
    return path.join(dir, ...key.split("/"));
  };
  return {
    kind: "local",
    async put({ key, body }) {
      const f = fileOf(key);
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, body);
    },
    async copy({ from, to }) {
      assertFinal(to);
      const t = path.join(dir, ...to.split("/"));
      await fs.mkdir(path.dirname(t), { recursive: true });
      await fs.copyFile(fileOf(from), t);
    },
    async remove(key) {
      await fs.rm(fileOf(key), { force: true });
    },
    async list(prefix) {
      const root = fileOf(prefix.replace(/\/?$/, "/") + "x").replace(/x$/, "");
      const out = [];
      async function walk(d, rel) {
        let entries = [];
        try {
          entries = await fs.readdir(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.isDirectory()) await walk(path.join(d, e.name), `${rel}${e.name}/`);
          else {
            const st = await fs.stat(path.join(d, e.name));
            out.push({ key: `${prefix.replace(/\/?$/, "/")}${rel}${e.name}`, lastModified: st.mtime, size: st.size });
          }
        }
      }
      await walk(root, "");
      return out;
    },
    publicUrl: (key) => `${baseUrl.replace(/\/$/, "")}/${key}`,
    fileOf,
  };
}
