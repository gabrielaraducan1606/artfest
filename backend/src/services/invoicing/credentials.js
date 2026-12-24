// src/services/invoicing/credentials.js
//
// Credențialele programului de facturare al furnizorului: criptate cu cheia integrărilor
// (INTEGRATION_CREDENTIALS_KEYS / INTEGRATION_CREDENTIALS_KEY, lib/secretBox.js), cu AAD legat de rândul de
// setări, furnizor și program: un blob copiat la alt furnizor / alt program nu se mai decriptează.
// Decriptate doar în memorie, pe durata unui apel; niciodată returnate în API sau scrise în jurnale.

import { createSecretBox } from "../../lib/secretBox.js";

export class InvoicingCredentialsError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const box = createSecretBox({
  envPrefix: "INTEGRATION_CREDENTIALS",
  logTag: "invoicing/crypto",
  configError: () => new InvoicingCredentialsError("invoicing_encryption_not_configured"),
  unreadableError: () => new InvoicingCredentialsError("invoicing_credentials_unreadable"),
});

export const isInvoicingEncryptionConfigured = (env = process.env) => box.isEncryptionConfigured(env);

const aad = ({ vendorId, provider }) => {
  if (!vendorId || !provider) throw new Error("invoicing/crypto: vendorId și provider sunt obligatorii");
  return Buffer.from(`vendor-invoicing:credentials:${vendorId}:${provider}`, "utf8");
};

export function sealInvoicingCredentials({ vendorId, provider }, credentials, env = process.env) {
  const { cipher, keyVersion } = box.encryptJson(credentials, aad({ vendorId, provider }), env);
  return { credentialsCipher: Buffer.from(cipher).toString("base64"), credentialsKeyVersion: keyVersion };
}

export function openInvoicingCredentials(settings, env = process.env) {
  if (!settings?.credentialsCipher) throw new InvoicingCredentialsError("invoicing_not_connected");
  return box.decryptJson(Buffer.from(settings.credentialsCipher, "base64"), settings.credentialsKeyVersion, aad(settings), env);
}

/** Pentru afișare: emailul mascat (a***@domeniu.ro). */
export function maskAccount(email) {
  const [user, domain] = String(email || "").split("@");
  if (!domain) return null;
  return `${user.slice(0, 1)}***@${domain}`;
}
