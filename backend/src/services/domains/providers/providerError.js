// backend/src/services/domains/providers/providerError.js
// Eroarea comună a adaptoarelor (Vercel real / simulat). code -> mesaj în domainRules.ERROR_MESSAGES.

export class ProviderError extends Error {
  constructor(code, message, { status = null, retryAfter = null, providerCode = null } = {}) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
    this.providerCode = providerCode;
  }
}
