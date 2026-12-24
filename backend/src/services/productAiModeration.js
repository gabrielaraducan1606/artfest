// backend/src/services/productAiModeration.js

/*
 * Moderare AI automată la adăugarea/editarea produselor (OpenAI Vision).
 *
 * Trei rezultate finale, mapate pe statusurile EXISTENTE ale produsului
 * (fără enum nou, fără sistem admin paralel):
 *
 *   AUTO_APPROVE        -> moderationStatus APPROVED (produsul continuă
 *                          automat în fluxul actual de publicare)
 *   NEEDS_ADMIN_REVIEW  -> moderationStatus PENDING (coada admin existentă,
 *                          exact ca înainte de moderarea AI)
 *   BLOCK_PUBLICATION   -> moderationStatus CHANGES_REQUESTED + mesaj clar
 *                          pentru vendor, per imagine (nu se publică până
 *                          nu înlocuiește imaginea)
 *
 * Reguli de siguranță:
 * - dubiu / confidence mic / eroare OpenAI -> NEEDS_ADMIN_REVIEW, niciodată
 *   auto-aprobare și niciodată respingere;
 * - BLOCK doar pentru încălcări CLARE (contact extern evident, material
 *   promoțional în locul produsului); logo/watermark -> admin;
 * - nu se atinge imaginea (doar URL-ul public e trimis la OpenAI);
 * - rezultatele per imagine sunt cache-uite după URL (o imagine înlocuită
 *   are alt URL), iar clasificarea după hash-ul textului + imaginea
 *   principală -> editările fără legătură (stoc, preț, disponibilitate)
 *   nu produc apeluri AI.
 *
 * Kill switch: PRODUCT_AI_MODERATION=off -> nu se face nicio analiză,
 * produsul rămâne PENDING (comportamentul dinainte).
 */

import crypto from "node:crypto";

import {
  isGpsrComplete,
  getGpsrMissingFields,
  GPSR_PRODUCT_FIELDS,
  VENDOR_GPSR_SELECT,
} from "../lib/gpsrCompliance.js";
import { carryReviewRequestOverModeration, getReviewRequest } from "./productReviewRequest.js";
import { getChangeRequest } from "./productChangeRequest.js";
import { gpsrDeclarationAllowsPublication } from "../lib/gpsrDeclaration.js";
import { aiResponsesCreate } from "./ai/aiUsageContext.js";
import { marketplaceFieldsSupported, marketplaceStatusSelect } from "../lib/marketplaceVisibility.js";

/*
 * Declarația GPSR per produs (lib/gpsrDeclaration.js): un produs creat după
 * intrarea în vigoare nu se aprobă automat fără declarația vânzătorului
 * pentru versiunea și datele curente. Rămâne PENDING, cu motivul de mai jos.
 */
export const GPSR_DECLARATION_REASON = "GPSR_DECLARATION_MISSING";

const VENDOR_GPSR_DECLARATION_MESSAGE =
  "Produsul a fost salvat, dar pentru publicare trebuie să confirmi informațiile privind siguranța produselor (GPSR). Deschide produsul, bifează confirmarea și salvează.";

export function isBlockedOnlyByGpsrDeclaration(aiModeration) {
  return Boolean(
    aiModeration &&
      aiModeration.decision === DECISIONS.NEEDS_ADMIN_REVIEW &&
      Array.isArray(aiModeration.reasons) &&
      aiModeration.reasons.length === 1 &&
      aiModeration.reasons[0] === GPSR_DECLARATION_REASON
  );
}

export async function applyGpsrDeclarationGate({ prisma, product, vendor, aiModeration, env }) {
  if (aiModeration?.decision !== DECISIONS.AUTO_APPROVE) return aiModeration;
  const allowed = await gpsrDeclarationAllowsPublication(prisma, { product, vendor, env });
  if (allowed) return aiModeration;
  return {
    ...aiModeration,
    decision: DECISIONS.NEEDS_ADMIN_REVIEW,
    reasons: [GPSR_DECLARATION_REASON],
  };
}


export const MODERATION_VERSION = "product-moderation-v1";

export const DECISIONS = Object.freeze({
  AUTO_APPROVE: "AUTO_APPROVE",
  NEEDS_ADMIN_REVIEW: "NEEDS_ADMIN_REVIEW",
  BLOCK_PUBLICATION: "BLOCK_PUBLICATION",
});

export const PRODUCT_TYPES = Object.freeze([
  "HANDMADE",
  "PERSONALIZED",
  "DIGITAL",
  "INDUSTRIAL",
  "POSSIBLE_RESELL",
  "UNKNOWN",
]);

/*
 * Praguri conservatoare. BLOCK cere o detecție sigură; orice detecție
 * nesigură de date de contact merge la admin, nu la vendor.
 */
/*
 * Politica de moderare, după magazinul produsului (decisă DOAR în backend):
 * - marketplace: regulile Artfest Marketplace, neschimbate (criteriul handmade inclus);
 * - independent: magazin exclusiv independent / în evaluare - fără criteriul handmade
 *   (produsele de serie, industriale sau revândute NU sunt respinse pentru asta), dar cu
 *   toate verificările de conținut + conformitate (interzise, contrafăcute, siguranță,
 *   proprietate intelectuală, afirmații înșelătoare, informații obligatorii lipsă).
 * Moderarea nu se dezactivează în niciun caz.
 */
export const MODERATION_POLICIES = Object.freeze({ MARKETPLACE: "marketplace", INDEPENDENT: "independent" });

// criteriile care țin DOAR de marketplace-ul handmade (eliminate în politica independentă)
export const MARKETPLACE_ONLY_ISSUES = Object.freeze([
  "POSSIBLE_RESELL",
  "POSSIBLE_INDUSTRIAL",
  "UNCLEAR_PRODUCT_TYPE",
  "UNCLEAR_HANDMADE",
  "POSSIBLE_STOCK_PHOTO",
]);

// verificările de conformitate (doar varianta independentă a promptului) -> verificare Admin
export const COMPLIANCE_ISSUES = Object.freeze({
  prohibitedItem: "PROHIBITED_ITEM",
  counterfeitRisk: "COUNTERFEIT_RISK",
  safetyRisk: "SAFETY_RISK",
  ipRisk: "IP_RISK",
  misleadingClaims: "MISLEADING_CLAIMS",
  missingMandatoryInfo: "MISSING_MANDATORY_INFO",
});
const COMPLIANCE_FIELDS = Object.keys(COMPLIANCE_ISSUES);

export function normalizeModerationPolicy(policy) {
  return policy === MODERATION_POLICIES.INDEPENDENT ? MODERATION_POLICIES.INDEPENDENT : MODERATION_POLICIES.MARKETPLACE;
}

/** Politica pentru un magazin: ELIGIBLE (sau câmp necunoscut / înainte de migrație) => marketplace. */
export function moderationPolicyForService(service) {
  const status = service?.marketplaceStatus;
  return status && status !== "ELIGIBLE" ? MODERATION_POLICIES.INDEPENDENT : MODERATION_POLICIES.MARKETPLACE;
}

export const THRESHOLDS = Object.freeze({
  BLOCK_MIN_CONFIDENCE: 0.85,
  AUTO_APPROVE_MIN_IMAGE_CONFIDENCE: 0.75,
  AUTO_APPROVE_MIN_HANDMADE_CONFIDENCE: 0.7,
  AUTO_APPROVE_MIN_CLASSIFICATION_CONFIDENCE: 0.7,
  PRODUCT_NOT_VISIBLE_MIN_CONFIDENCE: 0.7,
});

// Probleme care pot bloca publicarea (contact extern / material promoțional)
const CONTACT_ISSUES = Object.freeze({
  hasPhoneNumber: "PHONE_NUMBER",
  hasEmail: "EMAIL",
  hasUrl: "URL",
  hasSocialHandle: "SOCIAL_HANDLE",
  hasQrCode: "QR_CODE",
});

export const VENDOR_ISSUE_MESSAGES = Object.freeze({
  PHONE_NUMBER:
    "Am detectat un număr de telefon în această imagine. Te rugăm să încarci o imagine fără date de contact.",
  EMAIL:
    "Am detectat o adresă de email în această imagine. Te rugăm să încarci o imagine fără date de contact.",
  URL:
    "Am detectat un website sau un link extern în această imagine. Pentru publicarea pe Artfest, imaginea trebuie să fie fără date de contact externe.",
  SOCIAL_HANDLE:
    "Am detectat un cont de social media (de exemplu @utilizator) în această imagine. Pentru publicarea pe Artfest, imaginea trebuie să fie fără date de contact externe.",
  QR_CODE:
    "Am detectat un cod QR în această imagine. Te rugăm să folosești o imagine fără coduri care trimit în afara platformei.",
  PROMOTIONAL_MATERIAL:
    "Imaginea pare să fie un material promoțional, nu o fotografie clară a produsului. Te rugăm să adaugi o imagine în care produsul este vizibil.",
});

export const VENDOR_REVIEW_MESSAGE =
  "Produsul a fost trimis pentru o verificare suplimentară. Nu trebuie să faci nimic momentan.";

export const VENDOR_GPSR_MESSAGE =
  "Produsul este aproape gata de publicare. Completează informațiile de siguranță GPSR pentru a putea fi aprobat automat.";

/*
 * Ce lipsește, în cuvinte simple (grupat - vendorul completează o
 * secțiune, nu câmpuri tehnice). Ordinea = ordinea din formular.
 */
const GPSR_MISSING_LABELS = [
  ["isOwnManufacturer", "cine este producătorul produsului"],
  ["vendorGpsrManufacturer", "datele publice ale producătorului (nume, adresă, email), completate o singură dată"],
  ["manufacturerName", "datele producătorului (nume, adresă, email)"],
  ["manufacturerAddress", "datele producătorului (nume, adresă, email)"],
  ["manufacturerEmail", "datele producătorului (nume, adresă, email)"],
  ["manufacturerInEU", "dacă producătorul este stabilit în UE"],
  ["responsiblePersonName", "persoana responsabilă din UE"],
  ["responsiblePersonAddress", "persoana responsabilă din UE"],
  ["responsiblePersonEmail", "persoana responsabilă din UE"],
  ["safetyWarnings", "avertismentele de siguranță (sau confirmarea că nu se aplică)"],
  ["isForChildren", "dacă produsul este destinat copiilor"],
];

export function describeMissingGpsr(product, vendor = product?.service?.vendor ?? null) {
  const missing = new Set(getGpsrMissingFields(product, vendor));
  const labels = [];

  for (const [field, label] of GPSR_MISSING_LABELS) {
    if (missing.has(field) && !labels.includes(label)) {
      labels.push(label);
    }
  }

  return labels;
}

export const VENDOR_BLOCK_SUMMARY =
  "Produsul nu poate fi publicat încă din cauza unor imagini. După ce înlocuiești imaginile marcate și salvezi, produsul este verificat din nou automat.";

const MAX_IMAGES_PER_CALL = 6;

/* =========================================================
   Config
========================================================= */

export function isProductAiModerationEnabled(env = process.env) {
  const flag = String(env.PRODUCT_AI_MODERATION || "on")
    .trim()
    .toLowerCase();

  return !["off", "false", "0", "disabled"].includes(flag);
}

function getModel(env = process.env) {
  return String(env.PRODUCT_AI_MODERATION_MODEL || "gpt-4.1").trim();
}

function getTimeoutMs(env = process.env) {
  const value = Number(env.PRODUCT_AI_MODERATION_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 30000;
}

/* =========================================================
   Snapshot text / câmpuri relevante
========================================================= */

/*
 * Câmpurile care influențează clasificarea (și care, dacă se schimbă,
 * cer o nouă clasificare). Stocul, prețul, disponibilitatea etc. NU sunt
 * aici - nu produc apeluri AI.
 */
export const MODERATION_TEXT_FIELDS = Object.freeze([
  "title",
  "description",
  "category",
  "materialMain",
  "technique",
  "styleTags",
  "occasionTags",
  "dimensions",
  "careInstructions",
  "specialNotes",
  "optionsSchema",
  "customSchema",
  "repeatedGroups",
  "quoteSchema",
]);

function stableStringify(value) {
  if (value === undefined) return "null";

  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }

  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

/*
 * Diferența de preț a unei valori de variantă (priceDeltaCents) și
 * prețurile pe combinații (combinationPriceOverrides) NU sunt
 * conținut de moderat: o schimbare doar de preț nu cere o nouă verificare
 * și nu scoate un produs aprobat din publicare. O valoare transformată în
 * obiect doar pentru preț ({ value, label } identice) contează ca textul ei.
 */
function withoutVariantPricing(field, value) {
  if (field !== "optionsSchema" || !Array.isArray(value)) return value;

  return value.map((rawField) => {
    if (!rawField || typeof rawField !== "object") return rawField;
    // prețurile pe combinații (etapa 2) - tot preț, nu conținut
    const schemaField = { ...rawField };
    delete schemaField.combinationPriceOverrides;
    if (!Array.isArray(schemaField.options)) return schemaField;

    return {
      ...schemaField,
      options: schemaField.options.map((option) => {
        if (!option || typeof option !== "object" || Array.isArray(option)) return option;
        const { priceDeltaCents, ...rest } = option;
        const keys = Object.keys(rest);
        if (keys.length === 2 && keys.includes("value") && keys.includes("label") && rest.value === rest.label) {
          return rest.value;
        }
        return priceDeltaCents === undefined ? option : rest;
      }),
    };
  });
}

export function buildModerationText(product = {}) {
  const parts = {};

  for (const field of MODERATION_TEXT_FIELDS) {
    const value = withoutVariantPricing(field, product?.[field]);

    if (
      value === null ||
      value === undefined ||
      value === "" ||
      (Array.isArray(value) && value.length === 0)
    ) {
      continue;
    }

    parts[field] = value;
  }

  return parts;
}

export function hashModerationText(product = {}) {
  return crypto
    .createHash("sha256")
    .update(stableStringify(buildModerationText(product)))
    .digest("hex");
}

function normalizeImageList(images) {
  return (Array.isArray(images) ? images : [])
    .map((url) => String(url || "").trim())
    .filter(Boolean);
}

/*
 * Pentru PUT: s-a schimbat EFECTIV vreun câmp de conținut față de ce e în
 * DB? (frontendul poate retrimite tot payload-ul, inclusiv valori
 * neschimbate - asta nu trebuie să retrimită produsul la verificare.)
 */
export function hasActualContentChange(product = {}, patch = {}, fields = []) {
  return fields.some(
    (field) =>
      Object.prototype.hasOwnProperty.call(patch, field) &&
      stableStringify(withoutVariantPricing(field, patch[field] ?? null)) !==
        stableStringify(withoutVariantPricing(field, product?.[field] ?? null))
  );
}

/* =========================================================
   Plan de analiză (cache)
========================================================= */

/*
 * Ce trebuie analizat efectiv, pe baza rezultatului anterior:
 * - imaginile ale căror URL-uri au deja rezultat valid (aceeași versiune)
 *   sunt reutilizate, fără apel AI;
 * - clasificarea se reface doar dacă s-a schimbat textul relevant sau
 *   imaginea principală (sau nu există una validă).
 */
export function planModerationRun({ images, textHash, previous, policy = MODERATION_POLICIES.MARKETPLACE }) {
  const urls = normalizeImageList(images);

  const previousValid =
    previous && previous.version === MODERATION_VERSION ? previous : null;

  const cachedByUrl = new Map();

  for (const item of previousValid?.images || []) {
    if (item?.url && item.analyzed === true && item.checks) {
      cachedByUrl.set(item.url, item);
    }
  }

  const reused = [];
  const toAnalyze = [];

  urls.forEach((url, index) => {
    const cached = cachedByUrl.get(url);

    if (cached) {
      reused.push({ ...cached, index });
    } else {
      toAnalyze.push({ index, url });
    }
  });

  const coverUrl = urls[0] || null;

  const previousClassification = previousValid?.classification || null;

  const classificationReusable = Boolean(
    previousClassification &&
      previousClassification.analyzed === true &&
      previousValid.textHash === textHash &&
      previousClassification.coverUrl === coverUrl &&
      // altă politică = altă întrebare pusă AI-ului (alt prompt / altă schemă) -> clasificare nouă
      normalizeModerationPolicy(previousValid.policy) === normalizeModerationPolicy(policy)
  );

  return {
    urls,
    coverUrl,
    reused,
    toAnalyze,
    needsClassification: !classificationReusable,
    previousClassification: classificationReusable
      ? previousClassification
      : null,
  };
}

/* =========================================================
   Structured Output (JSON Schema strict)
   (varianta independentă: aceeași schemă + classification.compliance)
========================================================= */

const IMAGE_CHECK_FIELDS = [
  "hasPhoneNumber",
  "hasEmail",
  "hasUrl",
  "hasSocialHandle",
  "hasQrCode",
  "hasLogo",
  "hasWatermark",
  "hasPromotionalText",
  "isPromotionalMaterial",
  "productVisible",
  "looksLikeStockPhoto",
];

export const MODERATION_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["images", "classification"],
  properties: {
    images: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["imageIndex", ...IMAGE_CHECK_FIELDS, "confidence", "reasons"],
        properties: {
          imageIndex: { type: "integer" },
          ...Object.fromEntries(
            IMAGE_CHECK_FIELDS.map((field) => [field, { type: "boolean" }])
          ),
          confidence: { type: "number" },
          reasons: { type: "array", items: { type: "string" } },
        },
      },
    },
    classification: {
      type: "object",
      additionalProperties: false,
      required: [
        "type",
        "handmadeConfidence",
        "possibleResell",
        "textHasContactInfo",
        "confidence",
        "reasons",
        "signals",
      ],
      properties: {
        type: { type: "string", enum: [...PRODUCT_TYPES] },
        handmadeConfidence: { type: "number" },
        possibleResell: { type: "boolean" },
        textHasContactInfo: { type: "boolean" },
        confidence: { type: "number" },
        reasons: { type: "array", items: { type: "string" } },
        signals: { type: "array", items: { type: "string" } },
      },
    },
  },
});

function clamp01(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  return Math.min(1, Math.max(0, numeric));
}

function cleanStrings(value, max = 8) {
  return (Array.isArray(value) ? value : [])
    .filter((item) => typeof item === "string" && item.trim())
    .slice(0, max)
    .map((item) => item.trim().slice(0, 300));
}

/*
 * Validare strictă a răspunsului (pe lângă json_schema): orice abatere ->
 * null -> tratat ca AI_ANALYSIS_UNAVAILABLE (NEEDS_ADMIN_REVIEW).
 */
const COMPLIANCE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: [...COMPLIANCE_FIELDS, "reasons"],
  properties: {
    ...Object.fromEntries(COMPLIANCE_FIELDS.map((field) => [field, { type: "boolean" }])),
    reasons: { type: "array", items: { type: "string" } },
  },
});

export const INDEPENDENT_MODERATION_JSON_SCHEMA = Object.freeze({
  ...MODERATION_JSON_SCHEMA,
  properties: {
    ...MODERATION_JSON_SCHEMA.properties,
    classification: {
      ...MODERATION_JSON_SCHEMA.properties.classification,
      required: [...MODERATION_JSON_SCHEMA.properties.classification.required, "compliance"],
      properties: { ...MODERATION_JSON_SCHEMA.properties.classification.properties, compliance: COMPLIANCE_SCHEMA },
    },
  },
});

export function moderationSchemaFor(policy) {
  return normalizeModerationPolicy(policy) === MODERATION_POLICIES.INDEPENDENT
    ? INDEPENDENT_MODERATION_JSON_SCHEMA
    : MODERATION_JSON_SCHEMA;
}

function validateCompliance(value) {
  if (!value || typeof value !== "object") return null;
  for (const field of COMPLIANCE_FIELDS) {
    if (typeof value[field] !== "boolean") return null;
  }
  return {
    ...Object.fromEntries(COMPLIANCE_FIELDS.map((field) => [field, value[field]])),
    reasons: cleanStrings(value.reasons),
  };
}

export function validateModerationResponse(parsed, expectedIndexes = [], { policy = MODERATION_POLICIES.MARKETPLACE } = {}) {
  if (!parsed || typeof parsed !== "object") return null;
  if (!Array.isArray(parsed.images)) return null;

  const byIndex = new Map();

  for (const item of parsed.images) {
    if (!item || typeof item !== "object") return null;
    if (!Number.isInteger(item.imageIndex)) return null;

    for (const field of IMAGE_CHECK_FIELDS) {
      if (typeof item[field] !== "boolean") return null;
    }

    const confidence = clamp01(item.confidence);
    if (confidence === null) return null;

    byIndex.set(item.imageIndex, {
      checks: Object.fromEntries(
        IMAGE_CHECK_FIELDS.map((field) => [field, item[field]])
      ),
      confidence,
      reasons: cleanStrings(item.reasons),
    });
  }

  for (const index of expectedIndexes) {
    if (!byIndex.has(index)) return null;
  }

  const c = parsed.classification;

  if (!c || typeof c !== "object") return null;
  if (!PRODUCT_TYPES.includes(c.type)) return null;
  if (typeof c.possibleResell !== "boolean") return null;
  if (typeof c.textHasContactInfo !== "boolean") return null;

  const handmadeConfidence = clamp01(c.handmadeConfidence);
  const classificationConfidence = clamp01(c.confidence);

  if (handmadeConfidence === null || classificationConfidence === null) {
    return null;
  }

  // politica independentă: verificările de conformitate sunt obligatorii în răspuns
  let compliance;
  if (normalizeModerationPolicy(policy) === MODERATION_POLICIES.INDEPENDENT) {
    compliance = validateCompliance(c.compliance);
    if (!compliance) return null;
  }

  return {
    imagesByIndex: byIndex,
    classification: {
      type: c.type,
      handmadeConfidence,
      possibleResell: c.possibleResell,
      textHasContactInfo: c.textHasContactInfo,
      confidence: classificationConfidence,
      reasons: cleanStrings(c.reasons),
      signals: cleanStrings(c.signals),
      ...(compliance ? { compliance } : {}),
    },
  };
}

/* =========================================================
   Decizii (pure)
========================================================= */

/*
 * Verdict pentru O imagine. blockIssues = ce poate vedea vendorul ca
 * motiv de blocare; reviewIssues = semnale pentru admin (nu sperie
 * vendorul).
 */
export function decideImage(imageResult, { policy = MODERATION_POLICIES.MARKETPLACE } = {}) {
  const verdict = decideImageMarketplace(imageResult);
  if (normalizeModerationPolicy(policy) !== MODERATION_POLICIES.INDEPENDENT) return verdict;
  const reviewIssues = verdict.reviewIssues.filter((code) => !MARKETPLACE_ONLY_ISSUES.includes(code));
  return {
    ...verdict,
    reviewIssues,
    decision: verdict.blockIssues.length
      ? DECISIONS.BLOCK_PUBLICATION
      : reviewIssues.length
        ? DECISIONS.NEEDS_ADMIN_REVIEW
        : DECISIONS.AUTO_APPROVE,
  };
}

// regulile marketplace (neschimbate)
function decideImageMarketplace(imageResult) {
  if (!imageResult || imageResult.analyzed !== true || !imageResult.checks) {
    return {
      decision: DECISIONS.NEEDS_ADMIN_REVIEW,
      blockIssues: [],
      reviewIssues: ["AI_ANALYSIS_UNAVAILABLE"],
    };
  }

  const { checks } = imageResult;
  const confidence = clamp01(imageResult.confidence) ?? 0;
  const sure = confidence >= THRESHOLDS.BLOCK_MIN_CONFIDENCE;

  const blockIssues = [];
  const reviewIssues = [];

  for (const [field, code] of Object.entries(CONTACT_ISSUES)) {
    if (checks[field] === true) {
      // detecție nesigură de contact -> admin, nu blocare
      (sure ? blockIssues : reviewIssues).push(code);
    }
  }

  if (checks.isPromotionalMaterial === true) {
    if (sure && checks.productVisible === false) {
      blockIssues.push("PROMOTIONAL_MATERIAL");
    } else {
      reviewIssues.push("POSSIBLE_PROMOTIONAL_MATERIAL");
    }
  }

  // logo / watermark: deocamdată NU blocăm - admin decide
  if (checks.hasLogo === true) reviewIssues.push("LOGO");
  if (checks.hasWatermark === true) reviewIssues.push("WATERMARK");
  if (checks.hasPromotionalText === true) reviewIssues.push("PROMOTIONAL_TEXT");

  if (
    checks.productVisible === false &&
    !blockIssues.includes("PROMOTIONAL_MATERIAL")
  ) {
    reviewIssues.push("PRODUCT_NOT_VISIBLE");
  }

  if (checks.looksLikeStockPhoto === true) {
    reviewIssues.push("POSSIBLE_STOCK_PHOTO");
  }

  if (confidence < THRESHOLDS.AUTO_APPROVE_MIN_IMAGE_CONFIDENCE) {
    reviewIssues.push("LOW_CONFIDENCE");
  }

  const decision = blockIssues.length
    ? DECISIONS.BLOCK_PUBLICATION
    : reviewIssues.length
      ? DECISIONS.NEEDS_ADMIN_REVIEW
      : DECISIONS.AUTO_APPROVE;

  return { decision, blockIssues, reviewIssues };
}

export function decideClassification(classification, { policy = MODERATION_POLICIES.MARKETPLACE } = {}) {
  const verdict = decideClassificationMarketplace(classification);
  if (normalizeModerationPolicy(policy) !== MODERATION_POLICIES.INDEPENDENT) return verdict;
  if (!classification || classification.analyzed !== true) return verdict;

  const reviewIssues = verdict.reviewIssues.filter((code) => !MARKETPLACE_ONLY_ISSUES.includes(code));
  const compliance = classification.compliance;
  if (!compliance || typeof compliance !== "object") {
    // fără verificări de conformitate (ex. clasificare veche) -> nu se aprobă automat
    reviewIssues.push("COMPLIANCE_UNAVAILABLE");
  } else {
    for (const [field, code] of Object.entries(COMPLIANCE_ISSUES)) {
      if (compliance[field] === true) reviewIssues.push(code);
    }
  }
  return { ok: reviewIssues.length === 0, reviewIssues };
}

// regulile marketplace (neschimbate)
function decideClassificationMarketplace(classification) {
  if (!classification || classification.analyzed !== true) {
    return { ok: false, reviewIssues: ["AI_ANALYSIS_UNAVAILABLE"] };
  }

  const reviewIssues = [];
  const type = classification.type;

  if (type === "POSSIBLE_RESELL" || classification.possibleResell === true) {
    reviewIssues.push("POSSIBLE_RESELL");
  }

  if (type === "INDUSTRIAL") reviewIssues.push("POSSIBLE_INDUSTRIAL");
  if (type === "DIGITAL") reviewIssues.push("DIGITAL_PRODUCT");
  if (type === "UNKNOWN") reviewIssues.push("UNCLEAR_PRODUCT_TYPE");

  if (
    (type === "HANDMADE" || type === "PERSONALIZED") &&
    (clamp01(classification.handmadeConfidence) ?? 0) <
      THRESHOLDS.AUTO_APPROVE_MIN_HANDMADE_CONFIDENCE
  ) {
    reviewIssues.push("UNCLEAR_HANDMADE");
  }

  if (
    (clamp01(classification.confidence) ?? 0) <
    THRESHOLDS.AUTO_APPROVE_MIN_CLASSIFICATION_CONFIDENCE
  ) {
    reviewIssues.push("LOW_CONFIDENCE");
  }

  if (classification.textHasContactInfo === true) {
    reviewIssues.push("TEXT_CONTACT_INFO");
  }

  return { ok: reviewIssues.length === 0, reviewIssues };
}

/*
 * Decizia finală pentru produs. BLOCK > REVIEW > AUTO_APPROVE.
 * previouslyRejectedByAdmin: un produs respins / cu modificări cerute de
 * un admin nu se poate auto-aproba la retrimitere - revine la admin.
 */
export function decideProductModeration({
  images = [],
  classification = null,
  previouslyRejectedByAdmin = false,
  gpsrComplete = true,
  policy = MODERATION_POLICIES.MARKETPLACE,
}) {
  const imageVerdicts = images.map((image) => ({
    image,
    verdict: decideImage(image, { policy }),
  }));

  const classificationVerdict = decideClassification(classification, { policy });

  const reasons = new Set();

  for (const { verdict } of imageVerdicts) {
    verdict.blockIssues.forEach((code) => reasons.add(code));
    verdict.reviewIssues.forEach((code) => reasons.add(code));
  }

  classificationVerdict.reviewIssues.forEach((code) => reasons.add(code));

  if (!images.length) reasons.add("NO_IMAGES");

  const anyBlock = imageVerdicts.some(
    ({ verdict }) => verdict.decision === DECISIONS.BLOCK_PUBLICATION
  );

  const anyReview =
    !images.length ||
    !classificationVerdict.ok ||
    imageVerdicts.some(
      ({ verdict }) => verdict.decision === DECISIONS.NEEDS_ADMIN_REVIEW
    );

  let decision = anyBlock
    ? DECISIONS.BLOCK_PUBLICATION
    : anyReview
      ? DECISIONS.NEEDS_ADMIN_REVIEW
      : DECISIONS.AUTO_APPROVE;

  if (decision === DECISIONS.AUTO_APPROVE && previouslyRejectedByAdmin) {
    decision = DECISIONS.NEEDS_ADMIN_REVIEW;
    reasons.add("PREVIOUSLY_REJECTED_BY_ADMIN");
  }

  /*
   * GPSR: un produs altfel conform nu se publică automat fără datele de
   * siguranță. Nu e blocare (BLOCK are prioritate, fiind evaluat mai
   * sus) și nu schimbă aprobarea manuală - doar oprește auto-aprobarea.
   * Vendorul primește un mesaj acționabil (vezi
   * buildVendorModerationReport), nu mesajul neutru.
   */
  if (decision === DECISIONS.AUTO_APPROVE && gpsrComplete === false) {
    decision = DECISIONS.NEEDS_ADMIN_REVIEW;
    reasons.add("GPSR_INCOMPLETE");
  }

  const confidences = [
    ...images.map((image) => clamp01(image?.confidence)),
    clamp01(classification?.confidence),
  ].filter((value) => value !== null);

  return {
    decision,
    confidence: confidences.length ? Math.min(...confidences) : 0,
    reasons: [...reasons],
    images: imageVerdicts.map(({ image, verdict }) => ({
      ...image,
      decision: verdict.decision,
      issues: [...verdict.blockIssues, ...verdict.reviewIssues],
      blockIssues: verdict.blockIssues,
      message: verdict.blockIssues.length
        ? verdict.blockIssues
            .map((code) => VENDOR_ISSUE_MESSAGES[code])
            .filter(Boolean)
            .join(" ")
        : null,
    })),
  };
}

/* =========================================================
   Apel OpenAI
========================================================= */

const INDEPENDENT_PROMPT_INTRO = `Ești sistemul de moderare a produselor pentru un MAGAZIN INDEPENDENT găzduit de Artfest (NU marketplace-ul handmade).
Produsele pot fi de serie, industriale sau revândute: NU le trata ca problemă și nu judeca dacă sunt handmade.
Verifică în schimb conținutul imaginilor și al textului și conformitatea produsului.`;

const INDEPENDENT_COMPLIANCE_BLOCK = `
CONFORMITATE (classification.compliance; true doar pentru semnale concrete, nu pentru suspiciuni vagi):
- prohibitedItem: produs interzis la vânzare în UE / România (arme, droguri, medicamente fără autorizare, specii protejate etc.).
- counterfeitRisk: pare o contrafacere / copie a unei mărci.
- safetyRisk: risc evident de siguranță pentru consumator (ex. jucării cu piese mici fără avertizări, produse electrice improvizate).
- ipRisk: folosește mărci, personaje sau opere protejate fără semne de licență.
- misleadingClaims: afirmații înșelătoare (medicale, de eficiență, de origine sau „100% natural” nedemonstrat).
- missingMandatoryInfo: lipsesc informații esențiale pentru consumator care reies din tipul produsului (ex. compoziție pentru cosmetice, avertizări pentru jucării).
- reasons: motive scurte, în română, doar pentru problemele găsite.
Pentru câmpurile clasificării: completează-le normal; type și handmadeConfidence sunt doar informative aici.`;

function buildPrompt({ text, imageLabels, policy = MODERATION_POLICIES.MARKETPLACE }) {
  const prompt = buildMarketplacePrompt({ text, imageLabels });
  if (normalizeModerationPolicy(policy) !== MODERATION_POLICIES.INDEPENDENT) return prompt;
  const marketplaceIntro = "Ești sistemul de moderare a produselor pentru Artfest, un marketplace românesc de produse handmade.";
  return prompt.replace(marketplaceIntro, INDEPENDENT_PROMPT_INTRO).replace("TEXTUL PRODUSULUI (JSON):", `${INDEPENDENT_COMPLIANCE_BLOCK.trim()}\n\nTEXTUL PRODUSULUI (JSON):`);
}

// promptul marketplace (neschimbat)
function buildMarketplacePrompt({ text, imageLabels }) {
  return `
Ești sistemul de moderare a produselor pentru Artfest, un marketplace românesc de produse handmade.

Analizează imaginile (${imageLabels}) și textul produsului. Răspunde STRICT după schema JSON cerută.

PENTRU FIECARE IMAGINE (imageIndex = numărul din eticheta „Imagine #N” de dinaintea imaginii):
- hasPhoneNumber: un număr de telefon vizibil, folosit pentru contact.
- hasEmail: o adresă de email vizibilă.
- hasUrl: un website, domeniu sau link vizibil (www, .ro, .com etc.).
- hasSocialHandle: un @utilizator sau numele unui cont de social media / aplicație de mesagerie, folosit ca date de contact.
- hasQrCode: orice cod QR vizibil.
- hasLogo: un logo grafic ADĂUGAT peste fotografie (nu marca meșterului imprimată/gravată fizic pe produs).
- hasWatermark: un watermark suprapus peste fotografie.
- hasPromotionalText: text promoțional suprapus peste fotografie (reduceri, sloganuri, prețuri).
- isPromotionalMaterial: imaginea este un banner / flyer / reclamă, NU o fotografie a produsului.
- productVisible: produsul este vizibil clar în imagine.
- looksLikeStockPhoto: pare o fotografie de catalog/stoc a unui produs de serie (fundal de catalog de producător, imagine de pe alt site).
- confidence: cât de sigur ești pe analiza ACESTEI imagini (0-1).
- reasons: motive scurte, în română, doar pentru problemele găsite.
Nu marca drept date de contact etichete de mărime, dimensiuni, prețuri sau textul decorativ al produsului (ex. un nume personalizat gravat pe produs, un mesaj pe o felicitare).

CLASIFICAREA PRODUSULUI (din imagini + text):
- type: HANDMADE (lucrat manual / artizanal), PERSONALIZED (handmade personalizat), DIGITAL (produs digital), INDUSTRIAL (produs de serie), POSSIBLE_RESELL (pare revândut), UNKNOWN (neclar).
- handmadeConfidence: 0-1, cât de probabil e handmade.
- possibleResell: true doar dacă există semnale concrete de revânzare.
- textHasContactInfo: textul produsului conține telefon / email / link / cont social pentru contact în afara platformei.
- confidence: cât de sigur ești pe clasificare (0-1).
- reasons / signals: motive și semnale scurte, în română.
Nu decide arbitrar că un produs „nu este handmade”: dacă nu e clar, folosește UNKNOWN cu confidence mic.

TEXTUL PRODUSULUI (JSON):
${JSON.stringify(text).slice(0, 6000)}
`.trim();
}

async function callOpenAiModeration({ client, model, timeoutMs, batch, text, policy = MODERATION_POLICIES.MARKETPLACE }) {
  const content = [
    {
      type: "input_text",
      text: buildPrompt({
        text,
        imageLabels: batch.map((item) => `#${item.index + 1}`).join(", "),
        policy,
      }),
    },
  ];

  for (const item of batch) {
    content.push({ type: "input_text", text: `Imagine #${item.index + 1}:` });
    content.push({ type: "input_image", image_url: item.url, detail: "high" });
  }

  const response = await aiResponsesCreate(client, "product_moderation",
    {
      model,
      text: {
        format: {
          type: "json_schema",
          name: "product_moderation",
          strict: true,
          schema: moderationSchemaFor(policy),
        },
      },
      input: [{ role: "user", content }],
    },
    { timeout: timeoutMs }
  );

  let parsed = null;

  try {
    parsed = JSON.parse(response?.output_text || "");
  } catch {
    parsed = null;
  }

  // imageIndex din prompt e 1-based (eticheta „Imagine #N”)
  const validated = validateModerationResponse(
    parsed,
    batch.map((item) => item.index + 1),
    { policy }
  );

  if (!validated) {
    throw new Error("invalid_ai_response");
  }

  return validated;
}

/* =========================================================
   Rulare completă (nu aruncă niciodată)
========================================================= */

/*
 * Returnează noul obiect aiModeration (de salvat în Product.aiModeration).
 * Orice eroare/timeout/răspuns invalid -> imaginile/clasificarea
 * neanalizate rămân `analyzed: false` -> NEEDS_ADMIN_REVIEW cu motiv
 * intern AI_ANALYSIS_UNAVAILABLE (fără să fie cache-uite, deci se
 * reîncearcă la următoarea salvare).
 */
export async function runProductModeration({
  product,
  previous = null,
  previouslyRejectedByAdmin = false,
  // sursa centrală GPSR (Vendor.gpsrManufacturer*), pentru isOwnManufacturer = true
  vendor = product?.service?.vendor ?? null,
  client,
  env = process.env,
  now = () => new Date(),
  policy: requestedPolicy = MODERATION_POLICIES.MARKETPLACE,
}) {
  const policy = normalizeModerationPolicy(requestedPolicy);
  const text = buildModerationText(product);
  const textHash = hashModerationText(product);

  const plan = planModerationRun({
    images: product?.images,
    textHash,
    previous,
    policy,
  });

  const analyzedAt = now().toISOString();
  const model = getModel(env);
  const fresh = new Map();

  let classification = plan.previousClassification;
  let aiCalls = 0;
  let aiError = null;

  const work = [...plan.toAnalyze];

  // clasificarea are nevoie de imaginea principală + text
  if (
    plan.needsClassification &&
    plan.coverUrl &&
    !work.some((item) => item.index === 0)
  ) {
    work.unshift({ index: 0, url: plan.coverUrl });
  }

  const batches = [];

  for (let i = 0; i < work.length; i += MAX_IMAGES_PER_CALL) {
    batches.push(work.slice(i, i + MAX_IMAGES_PER_CALL));
  }

  for (const batch of batches) {
    try {
      if (!client?.responses?.create) {
        throw new Error("openai_client_unavailable");
      }

      aiCalls += 1;

      const result = await callOpenAiModeration({
        client,
        model,
        timeoutMs: getTimeoutMs(env),
        batch,
        text,
        policy,
      });

      for (const item of batch) {
        const imageResult = result.imagesByIndex.get(item.index + 1);

        fresh.set(item.url, {
          index: item.index,
          url: item.url,
          analyzed: true,
          checks: imageResult.checks,
          confidence: imageResult.confidence,
          reasons: imageResult.reasons,
          analyzedAt,
        });
      }

      if (plan.needsClassification && !classification) {
        classification = {
          ...result.classification,
          analyzed: true,
          coverUrl: plan.coverUrl,
          analyzedAt,
        };
      }
    } catch (error) {
      aiError = error;
      console.error(
        "[product-ai-moderation] OpenAI analysis failed:",
        error?.message || error
      );
    }
  }

  const images = plan.urls.map((url, index) => {
    const cached = plan.reused.find((item) => item.url === url);
    const analyzed = fresh.get(url);

    if (analyzed) return { ...analyzed, index };
    if (cached) return { ...cached, index };

    return { index, url, analyzed: false };
  });

  if (!classification) {
    classification = { analyzed: false, coverUrl: plan.coverUrl };
  }

  const decisionResult = decideProductModeration({
    images,
    classification,
    previouslyRejectedByAdmin,
    gpsrComplete: isGpsrComplete(product, vendor),
    policy,
  });

  const reasons = new Set(decisionResult.reasons);

  if (aiError) reasons.add("AI_ANALYSIS_UNAVAILABLE");

  return {
    version: MODERATION_VERSION,
    // politica folosită (magazin eligibil marketplace / independent); intrarea în marketplace re-verifică
    policy,
    decision: decisionResult.decision,
    confidence: decisionResult.confidence,
    reasons: [...reasons],
    images: decisionResult.images,
    classification,
    // persistent până la o aprobare de admin - vezi
    // isAdminReviewRequired (altfel, după primul reset, a doua editare
    // ar fi putut auto-aproba un produs respins manual)
    adminReviewRequired: previouslyRejectedByAdmin === true,
    textHash,
    model,
    aiCalls,
    analyzedAt,
  };
}

/*
 * Un produs respins / cu modificări cerute MANUAL de un admin nu se poate
 * auto-aproba la nicio retrimitere ulterioară, până când un admin îl
 * aprobă explicit (atunci statusul devine APPROVED și regula nu se mai
 * aplică). Primul reset șterge reviewedByUserId, deci marcajul trebuie
 * citit și din aiModeration.adminReviewRequired.
 */
export function isAdminReviewRequired(product) {
  if (!product) return false;

  const status = String(product.moderationStatus || "").toUpperCase();

  if (
    ["REJECTED", "CHANGES_REQUESTED"].includes(status) &&
    Boolean(product.reviewedByUserId)
  ) {
    return true;
  }

  return (
    status !== "APPROVED" &&
    product.aiModeration?.adminReviewRequired === true
  );
}

/* =========================================================
   Mapare pe produs + raport vendor
========================================================= */

export function buildBlockMessage(aiModeration) {
  const lines = (aiModeration?.images || [])
    .filter((image) => image.blockIssues?.length)
    .map((image) => `Imaginea ${image.index + 1}: ${image.message}`);

  return [VENDOR_BLOCK_SUMMARY, ...lines].join("\n");
}

/*
 * Patch-ul de status pentru produs, pe statusurile EXISTENTE.
 * Nu atinge isActive/isHidden: un produs ne-APPROVED nu apare public
 * (la fel ca orice produs PENDING nou).
 */
export function buildModerationStatusPatch(aiModeration, now = new Date()) {
  switch (aiModeration?.decision) {
    case DECISIONS.AUTO_APPROVE:
      return {
        moderationStatus: "APPROVED",
        moderationMessage: null,
        reviewedAt: now,
        reviewedByUserId: null,
        approvedAt: now,
      };

    case DECISIONS.BLOCK_PUBLICATION:
      return {
        moderationStatus: "CHANGES_REQUESTED",
        moderationMessage: buildBlockMessage(aiModeration),
        reviewedAt: now,
        reviewedByUserId: null,
        approvedAt: null,
      };

    default:
      return {
        moderationStatus: "PENDING",
        moderationMessage: null,
        reviewedAt: null,
        reviewedByUserId: null,
        approvedAt: null,
      };
  }
}

/*
 * Ce vede vendorul - fără coduri tehnice / motive interne. Doar pentru
 * produse ne-aprobate (produsele aprobate nu au nevoie de raport, iar
 * mapProduct e folosit și în listări publice).
 */
/*
 * Singurul lucru care a oprit auto-aprobarea e GPSR-ul incomplet (AI-ul
 * în sine era AUTO_APPROVE).
 */
export function isBlockedOnlyByGpsr(aiModeration) {
  return Boolean(
    aiModeration &&
      aiModeration.version === MODERATION_VERSION &&
      aiModeration.decision === DECISIONS.NEEDS_ADMIN_REVIEW &&
      Array.isArray(aiModeration.reasons) &&
      aiModeration.reasons.length === 1 &&
      aiModeration.reasons[0] === "GPSR_INCOMPLETE"
  );
}

/*
 * Reevaluare LOCALĂ după completarea GPSR (fără apel AI: imaginile și
 * clasificarea vin din cache-ul lui aiModeration). Doar pentru produse
 * PENDING oprite exclusiv de GPSR și doar dacă vendorul chiar a
 * schimbat un câmp GPSR. Produsele APPROVED nu sunt atinse; produsele
 * vechi fără aiModeration nu sunt reevaluate aici.
 */
export function needsGpsrReevaluation(product, gpsrPatch = {}) {
  if (!product || product.moderationStatus !== "PENDING") return false;
  if (!isBlockedOnlyByGpsr(product.aiModeration)) return false;

  return GPSR_PRODUCT_FIELDS.some(
    (field) =>
      Object.prototype.hasOwnProperty.call(gpsrPatch, field) &&
      (gpsrPatch[field] ?? null) !== (product[field] ?? null)
  );
}

export function buildVendorModerationReport(
  aiModeration,
  moderationStatus,
  reviewedByUserId = null,
  product = null,
  vendor = product?.service?.vendor ?? null
) {
  if (!aiModeration || aiModeration.version !== MODERATION_VERSION) {
    return null;
  }

  // un admin a decis după AI -> vendorul vede mesajul adminului, nu AI-ul
  if (reviewedByUserId) {
    return null;
  }

  const status = String(moderationStatus || "").toUpperCase();

  if (
    aiModeration.decision === DECISIONS.BLOCK_PUBLICATION &&
    status === "CHANGES_REQUESTED"
  ) {
    return {
      decision: DECISIONS.BLOCK_PUBLICATION,
      message: VENDOR_BLOCK_SUMMARY,
      images: (aiModeration.images || [])
        .filter((image) => image.blockIssues?.length)
        .map((image) => ({
          index: image.index,
          position: image.index + 1,
          url: image.url,
          issues: image.blockIssues,
          messages: image.blockIssues
            .map((code) => VENDOR_ISSUE_MESSAGES[code])
            .filter(Boolean),
        })),
    };
  }

  if (
    aiModeration.decision === DECISIONS.NEEDS_ADMIN_REVIEW &&
    status === "PENDING"
  ) {
    /*
     * Oprit DOAR de GPSR -> mesaj acționabil + ce lipsește (calculat pe
     * datele curente ale produsului), fără codul intern.
     */
    const missingGpsr =
      product && isBlockedOnlyByGpsr(aiModeration)
        ? describeMissingGpsr(product, vendor)
        : [];

    if (missingGpsr.length) {
      return {
        decision: DECISIONS.NEEDS_ADMIN_REVIEW,
        action: "COMPLETE_GPSR",
        message: VENDOR_GPSR_MESSAGE,
        missing: missingGpsr,
        images: [],
      };
    }
    if (isBlockedOnlyByGpsrDeclaration(aiModeration)) {
      return {
        decision: DECISIONS.NEEDS_ADMIN_REVIEW,
        action: "CONFIRM_GPSR",
        message: VENDOR_GPSR_DECLARATION_MESSAGE,
        images: [],
      };
    }

    return {
      decision: DECISIONS.NEEDS_ADMIN_REVIEW,
      message: VENDOR_REVIEW_MESSAGE,
      images: [],
    };
  }

  return null;
}

/*
 * Doar CALCULUL verdictului pentru un produs salvat (AI + poarta GPSR), fără
 * nicio scriere. Folosit de moderateSavedProduct (sincron) și de coada
 * asincronă (services/productModerationQueue.js) - aceleași reguli.
 */
export async function computeSavedProductModeration({
  prisma,
  product,
  previous = null,
  previouslyRejectedByAdmin = false,
  client,
  env = process.env,
}) {
  const policy = await resolveModerationPolicy(prisma, product);

  // GPSR: produsul salvat nu are relațiile încărcate - sursa centrală
  // (Vendor.gpsrManufacturer*) e citită aici, o singură dată
  const vendor =
    product.service?.vendor ??
    (await prisma.product
      .findUnique({
        where: { id: product.id },
        select: { service: { select: { vendor: { select: VENDOR_GPSR_SELECT } } } },
      })
      .then((row) => row?.service?.vendor ?? null)
      .catch(() => null));

  return applyGpsrDeclarationGate({
    prisma,
    product,
    vendor,
    env,
    aiModeration: await runProductModeration({
      product,
      previous,
      previouslyRejectedByAdmin,
      vendor,
      client,
      env,
      policy,
    }),
  });
}

/*
 * Politica după magazinul produsului, citită din baza de date (nu din ce trimite browserul).
 * Înainte de migrație / eroare de citire -> marketplace (regulile stricte, comportamentul de azi).
 */
export async function resolveModerationPolicy(prisma, product) {
  if (!marketplaceFieldsSupported()) return MODERATION_POLICIES.MARKETPLACE;
  if (product?.service && "marketplaceStatus" in product.service) return moderationPolicyForService(product.service);
  const serviceId = product?.serviceId;
  if (!serviceId && !product?.id) return MODERATION_POLICIES.MARKETPLACE;
  try {
    const service = serviceId
      ? await prisma.vendorService.findUnique({ where: { id: String(serviceId) }, select: { marketplaceStatus: true } })
      : (await prisma.product.findUnique({ where: { id: String(product.id) }, select: { service: { select: { marketplaceStatus: true } } } }))?.service;
    return moderationPolicyForService(service);
  } catch {
    return MODERATION_POLICIES.MARKETPLACE;
  }
}

/*
 * Datele de scris pe produs pentru un verdict: aiModeration nou (păstrând
 * solicitarea de modificări a adminului și verificarea cerută de vendor din
 * `currentAiModeration`, citit cât mai târziu) + statusul.
 */
export function buildModerationApplyData(aiModeration, currentAiModeration) {
  const { changeRequest, reviewRequest: savedReviewRequest } = currentAiModeration || {};
  const reviewRequest = carryReviewRequestOverModeration(savedReviewRequest, {
    decision: aiModeration.decision,
  });

  return {
    aiModeration: {
      ...aiModeration,
      ...(changeRequest ? { changeRequest } : {}),
      ...(reviewRequest ? { reviewRequest } : {}),
    },
    ...buildModerationStatusPatch(aiModeration),
  };
}

/*
 * Rulează moderarea pentru un produs deja salvat și îi aplică statusul.
 * Nu aruncă: dacă ceva neprevăzut eșuează, produsul rămâne cum a fost
 * salvat (PENDING -> coada admin, comportamentul dinainte).
 */
export async function moderateSavedProduct({
  prisma,
  product,
  previous = null,
  previouslyRejectedByAdmin = false,
  client,
  env = process.env,
}) {
  if (!product?.id || !isProductAiModerationEnabled(env)) {
    return product;
  }

  try {
    const aiModeration = await computeSavedProductModeration({
      prisma,
      product,
      previous,
      previouslyRejectedByAdmin,
      client,
      env,
    });

    // solicitarea de modificări a adminului (services/productChangeRequest.js)
    // și verificarea cerută de vendor (services/productReviewRequest.js)
    // nu sunt rezultate AI - se păstrează peste o analiză nouă. Recitite
    // acum: o solicitare trimisă în timpul analizei (secunde) nu se pierde.
    const latest = await prisma.product
      .findUnique({ where: { id: product.id }, select: { aiModeration: true } })
      .catch(() => null);

    return await prisma.product.update({
      where: { id: product.id },
      data: buildModerationApplyData(aiModeration, latest ? latest.aiModeration : product.aiModeration),
    });
  } catch (error) {
    console.error(
      "[product-ai-moderation] could not apply moderation:",
      error?.message || error
    );

    return product;
  }
}

/*
 * GPSR central (Vendor.gpsrManufacturer*) completat/modificat: produsele
 * PENDING ale vendorului se aprobă automat DOAR dacă se poate demonstra
 * determinist că singurul motiv al opririi a fost lipsa GPSR. Fără apel AI
 * (doar rezultatul deja salvat). Orice dubiu -> produsul rămâne PENDING.
 *
 * Condiții (toate obligatorii):
 * - status PENDING, isOwnManufacturer = true (doar acestea depind de vendor);
 * - aiModeration curent: decizie NEEDS_ADMIN_REVIEW cu motivul UNIC
 *   GPSR_INCOMPLETE (adică AI-ul ar fi aprobat; nicio altă problemă, nici
 *   PREVIOUSLY_REJECTED_BY_ADMIN / AI_ANALYSIS_UNAVAILABLE);
 * - fără review uman: adminReviewRequired, reviewedByUserId, respingere /
 *   modificări cerute de admin (isAdminReviewRequired);
 * - fără solicitare de modificări (changeRequest) nerezolvată și fără
 *   verificare cerută de vendor (reviewRequest) deschisă;
 * - conținutul nu s-a schimbat de la analiză: același textHash și exact
 *   aceleași imagini, toate analizate, în aceeași ordine;
 * - GPSR complet ACUM (cu sursa centrală) și decizia recalculată din
 *   cache = AUTO_APPROVE.
 * Actualizarea e condiționată (updateMany pe id + PENDING + updatedAt
 * citit), ca o modificare concurentă să nu fie suprascrisă.
 */
export function canAutoApproveAfterVendorGpsr(product, vendor) {
  if (!product || product.moderationStatus !== "PENDING") return null;
  if (product.isOwnManufacturer !== true) return null;

  const ai = product.aiModeration;
  if (!isBlockedOnlyByGpsr(ai)) return null;
  if (ai.adminReviewRequired === true || product.reviewedByUserId) return null;
  if (isAdminReviewRequired(product)) return null;

  const changeRequest = getChangeRequest(product);
  if (changeRequest && !changeRequest.resolvedAt) return null;

  const reviewRequest = getReviewRequest(product);
  if (reviewRequest && reviewRequest.status !== "RESOLVED") return null;

  if (ai.textHash !== hashModerationText(product)) return null;

  const urls = normalizeImageList(product.images);
  const cached = Array.isArray(ai.images) ? ai.images : [];
  if (
    !urls.length ||
    urls.length !== cached.length ||
    urls.some((url, index) => cached[index]?.url !== url || cached[index]?.analyzed !== true)
  ) {
    return null;
  }

  if (ai.classification?.analyzed !== true || ai.classification.coverUrl !== urls[0]) return null;

  if (!isGpsrComplete(product, vendor)) return null;

  const result = decideProductModeration({
    images: cached.map((image, index) => ({ ...image, index })),
    classification: ai.classification,
    previouslyRejectedByAdmin: false,
    gpsrComplete: true,
    policy: ai.policy,
  });

  if (result.decision !== DECISIONS.AUTO_APPROVE) return null;

  return {
    ...ai,
    decision: result.decision,
    confidence: result.confidence,
    reasons: result.reasons,
    images: result.images,
    gpsrReevaluatedAt: new Date().toISOString(),
  };
}

export async function reevaluateVendorGpsrBlockedProducts({ prisma, vendorId, env = process.env }) {
  if (!vendorId || !isProductAiModerationEnabled(env)) return { approved: [] };

  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    select: VENDOR_GPSR_SELECT,
  });

  const candidates = await prisma.product.findMany({
    where: {
      moderationStatus: "PENDING",
      isOwnManufacturer: true,
      service: { is: { vendorId } },
    },
    include: { service: { select: { id: true, ...marketplaceStatusSelect() } } },
  });

  const approved = [];

  for (const product of candidates) {
    // analiza salvată e pe altă politică decât cea curentă a magazinului -> rămâne PENDING (re-verificare)
    if (normalizeModerationPolicy(product.aiModeration?.policy) !== moderationPolicyForService(product.service)) continue;
    const candidate = canAutoApproveAfterVendorGpsr(product, vendor);
    if (!candidate) continue;
    // fără declarația GPSR curentă (datele centrale tocmai s-au schimbat) -> rămâne PENDING
    const aiModeration = await applyGpsrDeclarationGate({ prisma, product, vendor, aiModeration: candidate, env });
    if (aiModeration.decision !== DECISIONS.AUTO_APPROVE) continue;

    const { count } = await prisma.product.updateMany({
      where: { id: product.id, moderationStatus: "PENDING", updatedAt: product.updatedAt },
      data: { aiModeration, ...buildModerationStatusPatch(aiModeration) },
    });

    if (count === 1) approved.push(product.id);
  }

  return { approved };
}
