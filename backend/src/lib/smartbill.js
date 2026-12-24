const SMARTBILL_BASE_URL = "https://ws.smartbill.ro/SBORO/api";

function smartBillAuthHeader() {
  const email = process.env.SMARTBILL_EMAIL;
  const token = process.env.SMARTBILL_TOKEN;

  if (!email || !token) {
    throw new Error("SMARTBILL_CREDENTIALS_MISSING");
  }

  return `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
}

function toDateOnly(d) {
  return new Date(d).toISOString().slice(0, 10);
}

export async function createSmartBillInvoice({
  client,
  issueDate,
  dueDate,
  seriesName,
  currency = "RON",
  totalNet,
  vatRate = 21,
  description,
}) {
  const companyVatCode = process.env.SMARTBILL_COMPANY_VAT_CODE;

  if (!companyVatCode) {
    throw new Error("SMARTBILL_COMPANY_VAT_CODE_MISSING");
  }

  const payload = {
    companyVatCode,
    isDraft: false,
    issueDate: toDateOnly(issueDate),
    dueDate: toDateOnly(dueDate),
    seriesName,
    currency,
    language: "RO",
    useStock: false,
    client: {
      name: client.name,
      vatCode: client.vatCode || "",
      regCom: client.regCom || "",
      address: client.address || "",
      city: client.city || "",
      country: "Romania",
      email: client.email || "",
      isTaxPayer: Boolean(client.isTaxPayer),
      saveToDb: true,
    },
    products: [
      {
        name: description,
        code: "COMISION-PLATFORMA",
        measuringUnitName: "buc",
        currency,
        quantity: 1,
        price: Number(totalNet),
        isTaxIncluded: false,
        taxName: Number(vatRate) > 0 ? "Normala" : "Scutit",
taxPercentage: Number(vatRate || 0),
        isService: true,
        saveToDb: true,
      },
    ],
  };

  const res = await fetch(`${SMARTBILL_BASE_URL}/invoice`, {
    method: "POST",
    headers: {
      Authorization: smartBillAuthHeader(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const err = new Error(data?.message || data?.errorText || "SMARTBILL_CREATE_FAILED");
    err.details = data;
    throw err;
  }

  return data;
}

export async function getSmartBillInvoicePdfBuffer({ seriesName, number }) {
  const companyVatCode = process.env.SMARTBILL_COMPANY_VAT_CODE;

  const url = new URL(`${SMARTBILL_BASE_URL}/invoice/pdf`);
  url.searchParams.set("cif", companyVatCode);
  url.searchParams.set("seriesname", seriesName);
  url.searchParams.set("number", number);

  const res = await fetch(url, {
    headers: {
      Authorization: smartBillAuthHeader(),
    },
  });

  if (!res.ok) {
    throw new Error("SMARTBILL_PDF_FAILED");
  }

  return Buffer.from(await res.arrayBuffer());
}

/* ===================== Facturi de abonament ===================== */

/**
 * Cum s-a încheiat o încercare de emitere:
 *  - "rejected": SmartBill a refuzat explicit, factura sigur nu există;
 *  - "not_sent": cererea nu a ajuns la SmartBill sau a fost oprită de limita de apeluri;
 *  - "unknown": nu știm dacă factura există. NU se retrimite: API-ul nu are cheie de idempotență.
 */
export class SmartBillIssueError extends Error {
  constructor(outcome, message) {
    super(message);
    this.outcome = outcome;
  }
}

const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
const ISSUE_TIMEOUT_MS = 30_000;

const errorTextOf = (data) => data?.errorText || data?.errors?.[0]?.message || "";

/**
 * Emite o factură prin endpointul documentat (POST /invoice/v2).
 * @returns {Promise<{ series: string, number: string, documentId: string | null }>}
 * @throws {SmartBillIssueError}
 */
export async function issueSmartBillInvoice(payload) {
  let headers;
  try {
    if (!process.env.SMARTBILL_COMPANY_VAT_CODE) throw new Error("SMARTBILL_COMPANY_VAT_CODE_MISSING");
    headers = { Authorization: smartBillAuthHeader(), "Content-Type": "application/json", Accept: "application/json" };
  } catch (error) {
    throw new SmartBillIssueError("not_sent", error.message);
  }

  let res;
  try {
    res = await fetch(`${SMARTBILL_BASE_URL}/invoice/v2`, {
      method: "POST",
      headers,
      body: JSON.stringify({ companyVatCode: process.env.SMARTBILL_COMPANY_VAT_CODE, ...payload }),
      signal: AbortSignal.timeout(ISSUE_TIMEOUT_MS),
    });
  } catch (error) {
    const notSent = NOT_SENT_CODES.has(error?.cause?.code);
    throw new SmartBillIssueError(notSent ? "not_sent" : "unknown", `Fără răspuns de la SmartBill (${error?.cause?.code || error?.name})`);
  }

  const data = await res.json().catch(() => null);
  const errorText = errorTextOf(data);

  if (res.status === 429) throw new SmartBillIssueError("not_sent", "Limita de apeluri SmartBill a fost depășită");
  if (res.status >= 500 || res.status === 408) throw new SmartBillIssueError("unknown", `SmartBill a răspuns ${res.status} ${errorText}`.trim());
  if (res.status >= 400) throw new SmartBillIssueError("rejected", errorText || `SmartBill a răspuns ${res.status}`);
  if (errorText) throw new SmartBillIssueError("rejected", errorText);
  if (!res.ok || !data?.number || !data?.series) throw new SmartBillIssueError("unknown", "SmartBill nu a returnat seria și numărul facturii");

  return { series: String(data.series), number: String(data.number), documentId: data.documentId ? String(data.documentId) : null };
}

/** Totalul unei facturi existente, doar citire. null = factura nu există. */
export async function getSmartBillInvoiceTotal({ seriesName, number }) {
  const url = new URL(`${SMARTBILL_BASE_URL}/invoice/paymentstatus`);
  url.searchParams.set("cif", process.env.SMARTBILL_COMPANY_VAT_CODE);
  url.searchParams.set("seriesname", seriesName);
  url.searchParams.set("number", number);

  const res = await fetch(url, {
    headers: { Authorization: smartBillAuthHeader(), Accept: "application/json" },
    signal: AbortSignal.timeout(ISSUE_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  if (res.status === 400) return null;
  if (!res.ok || errorTextOf(data) || !Number.isFinite(data?.invoiceTotalAmount)) throw new Error("SMARTBILL_STATUS_FAILED");
  return data.invoiceTotalAmount;
}
