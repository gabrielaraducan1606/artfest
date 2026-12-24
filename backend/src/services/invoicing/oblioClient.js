// src/services/invoicing/oblioClient.js
//
// Clientul Oblio pentru contul PROPRIU al furnizorului, strict după documentația oficială (https://www.oblio.eu/api):
//  - token: POST /api/authorize/token (application/x-www-form-urlencoded: client_id = emailul contului,
//    client_secret = cheia din „Setări > Date cont”), răspuns { access_token, expires_in, token_type };
//  - firme: GET /api/nomenclature/companies -> data[] { cif, company, userTypeAccess };
//  - serii: GET /api/nomenclature/series?cif= -> data[] { type, name, start, next, default };
//  - cote TVA: GET /api/nomenclature/vat_rates?cif= -> data[] { name, percent, default };
//  - factură: POST /api/docs/invoice (JSON) -> { status, statusMessage, data: { seriesName, number, link } },
//    cu idempotencyKey („cheie unică pentru a evita dublarea”);
//  - document: GET /api/docs/invoice/list?cif&seriesName&number&withEinvoiceStatus=1 -> data[] cu einvoiceStatus
//    { text, sent, code } (-1 netrimis, 0 în procesare, 1 trimis, 2 erori);
//  - storno: POST /api/docs/invoice cu referenceDocument { type: "Factura", seriesName, number, refund }.
//  Erori: HTTP 400 / 401 cu mesaj (forma nedocumentată). Limite: 30 cereri / 100 s la emitere.
// Trimiterea în SPV (POST /api/docs/einvoice) NU e implementată: transmiterea la ANAF rămâne dezactivată.
// `fetchImpl` se injectează (testele folosesc doar răspunsuri simulate, fără rețea).

export const OBLIO_BASE_URL = "https://www.oblio.eu/api";
const TIMEOUT_MS = 30_000;
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * outcome: "rejected" (Oblio a refuzat explicit: documentul sigur nu există), "not_sent" (cererea nu a ajuns),
 * "unknown" (nu știm dacă documentul există: se reia DOAR cu aceeași idempotencyKey), "auth" (credențiale).
 */
export class OblioError extends Error {
  constructor(outcome, message, status = null) {
    super(message);
    this.outcome = outcome;
    this.status = status;
  }
}

const messageOf = (data) => String(data?.statusMessage || data?.message || data?.error || "").slice(0, 300);

export function createOblioClient({ email, secret, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  let token = null;
  let tokenUntil = 0;

  async function call(url, init) {
    try {
      return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      const code = error?.cause?.code;
      throw new OblioError(NOT_SENT_CODES.has(code) ? "not_sent" : "unknown", `Fără răspuns de la Oblio (${code || error?.name || "eroare"})`);
    }
  }

  async function authorize(force = false) {
    if (!force && token && now() < tokenUntil) return token;
    const body = new URLSearchParams({ client_id: String(email || ""), client_secret: String(secret || "") });
    const res = await call(`${OBLIO_BASE_URL}/authorize/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
    });
    const data = await res.json().catch(() => null);
    if (res.status === 400 || res.status === 401) throw new OblioError("auth", messageOf(data) || "Datele de conectare Oblio nu sunt valide.", res.status);
    if (!res.ok || !data?.access_token) throw new OblioError("not_sent", `Oblio a răspuns ${res.status} la autentificare`, res.status);
    token = data.access_token;
    // reînnoire cu 60 s înainte de expirare (expires_in vine ca text, ex. "3600")
    tokenUntil = now() + Math.max(60, Number(data.expires_in) || 3600) * 1000 - 60_000;
    return token;
  }

  /** Cerere autorizată; la 401 se reînnoiește tokenul o singură dată (doar pentru citiri, vezi `retryAuth`). */
  async function request(method, path, { query = null, json = null, retryAuth = true, issuing = false } = {}) {
    const url = new URL(`${OBLIO_BASE_URL}${path}`);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const send = async () =>
      call(url, {
        method,
        headers: { Authorization: `Bearer ${await authorize()}`, Accept: "application/json", ...(json ? { "Content-Type": "application/json" } : {}) },
        ...(json ? { body: JSON.stringify(json) } : {}),
      });
    let res = await send();
    if (res.status === 401 && retryAuth) {
      await authorize(true);
      res = await send();
    }
    const data = await res.json().catch(() => null);
    if (res.status === 401) throw new OblioError("auth", messageOf(data) || "Autorizarea Oblio a expirat sau nu este validă.", 401);
    if (res.status === 429) throw new OblioError("not_sent", "Limita de apeluri Oblio a fost depășită. Încearcă din nou peste câteva minute.", 429);
    if (res.status >= 500 || res.status === 408) {
      throw new OblioError(issuing ? "unknown" : "not_sent", `Oblio a răspuns ${res.status} ${messageOf(data)}`.trim(), res.status);
    }
    if (res.status >= 400) throw new OblioError("rejected", messageOf(data) || `Oblio a răspuns ${res.status}`, res.status);
    if (!data || (data.status !== undefined && Number(data.status) !== 200)) {
      throw new OblioError(issuing ? "unknown" : "not_sent", messageOf(data) || "Răspuns Oblio neașteptat", res.status);
    }
    return data.data;
  }

  return {
    authorize,
    async listCompanies() {
      const rows = await request("GET", "/nomenclature/companies");
      return (Array.isArray(rows) ? rows : []).map((c) => ({ cif: String(c.cif || ""), name: String(c.company || ""), access: c.userTypeAccess || null }));
    },
    async listSeries(cif) {
      const rows = await request("GET", "/nomenclature/series", { query: { cif } });
      return (Array.isArray(rows) ? rows : []).map((s) => ({ type: s.type, name: String(s.name || ""), next: s.next ?? null, isDefault: Boolean(s.default) }));
    },
    async listVatRates(cif) {
      const rows = await request("GET", "/nomenclature/vat_rates", { query: { cif } });
      return (Array.isArray(rows) ? rows : []).map((v) => ({ name: String(v.name || ""), percent: Number(v.percent), isDefault: Boolean(v.default) }));
    },
    /** Emitere: NU se reîncearcă automat la 401 (ar putea emite de două ori fără să știm); cheia e obligatorie. */
    async createInvoice(payload) {
      if (!payload?.idempotencyKey) throw new OblioError("rejected", "idempotencyKey lipsește");
      const data = await request("POST", "/docs/invoice", { json: payload, issuing: true, retryAuth: false });
      if (!data?.seriesName || !data?.number) throw new OblioError("unknown", "Oblio nu a returnat seria și numărul facturii");
      return { seriesName: String(data.seriesName), number: String(data.number), link: data.link ? String(data.link) : null };
    },
    /** Documentul emis, cu starea e-Factura (doar citire). null = nu există. */
    async findInvoice({ cif, seriesName, number }) {
      const rows = await request("GET", "/docs/invoice/list", { query: { cif, seriesName, number, withEinvoiceStatus: 1, limitPerPage: 10 } });
      const list = Array.isArray(rows) ? rows : [];
      const found = list.find((d) => String(d.seriesName) === String(seriesName) && String(d.number) === String(number));
      if (!found) return null;
      return {
        seriesName: String(found.seriesName),
        number: String(found.number),
        total: found.total != null ? Number(found.total) : null,
        canceled: Boolean(Number(found.canceled)),
        link: found.link ? String(found.link) : null,
        clientCif: found.client?.cif ? String(found.client.cif) : null,
        einvoice: found.einvoiceStatus ? { code: Number(found.einvoiceStatus.code), text: String(found.einvoiceStatus.text || ""), sent: Boolean(found.einvoiceStatus.sent) } : null,
      };
    },
    /** PDF-ul de la linkul întors de Oblio (doar pe server; linkul nu ajunge la client). */
    async downloadPdf(link) {
      if (!link || !/^https:\/\/(www\.)?oblio\.eu\//.test(link)) throw new OblioError("rejected", "Link Oblio invalid");
      const res = await call(link, { method: "GET" });
      if (!res.ok) throw new OblioError("not_sent", `Descărcarea PDF a eșuat (${res.status})`, res.status);
      return Buffer.from(await res.arrayBuffer());
    },
  };
}

/** Cererea de emitere din ciorna furnizorului (prețuri fără TVA, cota TVA a furnizorului, mapată pe numele Oblio). */
export function buildOblioInvoicePayload({ cif, seriesName, invoice, vatRates, idempotencyKey }) {
  const products = (invoice.lines || []).map((line) => {
    const percent = Number(line.vatRate || 0);
    const matches = vatRates.filter((v) => v.percent === percent);
    if (matches.length !== 1) {
      const error = new OblioError("rejected", `Cota TVA ${percent}% nu există (o singură dată) în contul Oblio.`);
      error.code = "vat_rate_not_in_oblio";
      throw error;
    }
    return {
      name: String(line.description || "").slice(0, 250),
      price: Number(line.unitNet),
      measuringUnit: "buc",
      currency: invoice.currency || "RON",
      vatName: matches[0].name,
      vatPercentage: percent,
      vatIncluded: 0,
      quantity: Number(line.quantity),
      save: 0,
    };
  });
  return {
    cif,
    seriesName,
    issueDate: new Date(invoice.issueDate).toISOString().slice(0, 10),
    ...(invoice.dueDate ? { dueDate: new Date(invoice.dueDate).toISOString().slice(0, 10) } : {}),
    currency: invoice.currency || "RON",
    language: "RO",
    client: {
      name: invoice.clientName || "Client",
      address: invoice.clientAddress || "",
      email: invoice.clientEmail || "",
      phone: invoice.clientPhone || "",
      country: "Romania",
      save: 0,
    },
    products,
    sendEmail: 0,
    useStock: 0,
    idempotencyKey,
  };
}

/**
 * Storno (pregătit, NEEXPUS în rute): fără linii = integral (exemplul oficial), cu linii = parțial (cantități negative).
 * `refund` (0/1) e explicit: documentația îl descrie ca ștergerea încasării legate; nu presupunem o valoare.
 */
export function buildOblioStornoPayload({ cif, seriesName, original, lines = null, refund, idempotencyKey }) {
  if (refund !== 0 && refund !== 1) throw new OblioError("rejected", "refund (0/1) trebuie ales explicit");
  return {
    cif,
    seriesName,
    referenceDocument: { type: "Factura", seriesName: original.seriesName, number: original.number, refund },
    ...(lines ? { products: lines.map((l) => ({ ...l, quantity: -Math.abs(Number(l.quantity)) })) } : {}),
    idempotencyKey,
  };
}
