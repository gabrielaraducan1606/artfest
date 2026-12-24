// src/services/invoicing/privateDocuments.js
//
// Stocarea PRIVATĂ a facturilor furnizorilor (PDF încărcat sau descărcat din programul de facturare).
// Folosește infrastructura R2 existentă (aceleași credențiale de cont), dar un bucket SEPARAT, fără acces public:
//   R2_PRIVATE_BUCKET_NAME=<bucket fără domeniu public>
// Bucketul obișnuit (R2_BUCKET_NAME) are domeniu public (R2_PUBLIC_BASE_URL), deci NU se folosește pentru facturi.
// Fără bucket privat configurat, încărcarea e refuzată (nu există cale de rezervă publică).
// Descărcarea trece DOAR prin backend, după verificarea dreptului de acces (fără URL-uri publice permanente).

import crypto from "node:crypto";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

export const MAX_INVOICE_PDF_BYTES = 10 * 1024 * 1024;

export class PrivateDocumentError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export const privateBucketName = (env = process.env) => String(env.R2_PRIVATE_BUCKET_NAME || "").trim() || null;

/** Validare: doar PDF real (semnătura %PDF-), nevid, sub limită. */
export function validateInvoicePdf(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new PrivateDocumentError("invoice_file_missing");
  if (buffer.length > MAX_INVOICE_PDF_BYTES) throw new PrivateDocumentError("invoice_file_too_large", 413);
  if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw new PrivateDocumentError("invoice_file_not_pdf", 415);
  return { size: buffer.length, sha256: crypto.createHash("sha256").update(buffer).digest("hex") };
}

let defaultClient = null;
async function r2() {
  if (!defaultClient) defaultClient = (await import("../r2Storage.js")).r2Client;
  return defaultClient;
}

/** Cheie imprevizibilă, fără date personale în nume. */
export const newDocumentKey = ({ vendorId, invoiceId }) =>
  `vendor-invoices/${vendorId}/${invoiceId}/${crypto.randomBytes(16).toString("hex")}.pdf`;

export async function putInvoicePdf({ key, buffer, env = process.env, client = null }) {
  const Bucket = privateBucketName(env);
  if (!Bucket) throw new PrivateDocumentError("private_storage_not_configured", 503);
  const meta = validateInvoicePdf(buffer);
  await (client || (await r2())).send(
    new PutObjectCommand({ Bucket, Key: key, Body: buffer, ContentType: "application/pdf", CacheControl: "private, no-store" })
  );
  return { key, bucket: "private", size: meta.size, sha256: meta.sha256, mime: "application/pdf" };
}

export async function getInvoicePdf({ key, env = process.env, client = null }) {
  const Bucket = privateBucketName(env);
  if (!Bucket) throw new PrivateDocumentError("private_storage_not_configured", 503);
  const out = await (client || (await r2())).send(new GetObjectCommand({ Bucket, Key: key }));
  return Buffer.from(await out.Body.transformToByteArray());
}
