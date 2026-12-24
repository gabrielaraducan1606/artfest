import { AsyncLocalStorage } from "node:async_hooks";

// Prisma în memorie, doar pentru testele mecanismului juridic. NU e
// importat de cod de producție. Acoperă strict operațiile folosite de
// serviciile legal*/reacceptance*/policyEmail*.

let counter = 0;
const nextId = (prefix) => `${prefix}_${++counter}`;

const MODELS = {
  user: { defaults: { status: "ACTIVE", role: "USER" }, unique: {} },
  // valorile implicite din schema Prisma (migrația marketplace_eligibility): furnizorii și magazinele existente
  vendor: { defaults: { activityDomain: "HANDMADE_EVENTS" }, unique: {} },
  userPolicy: {
    defaults: { isActive: true, isRequired: true },
    unique: { document_version: ["document", "version"] },
  },
  vendorPolicy: {
    defaults: { isActive: true, isRequired: true },
    unique: { document_version: ["document", "version"] },
  },
  userConsent: {
    defaults: {},
    unique: { userId_document_version: ["userId", "document", "version"] },
    autoDate: "givenAt",
  },
  vendorAcceptance: {
    defaults: {},
    unique: { vendorId_document_version: ["vendorId", "document", "version"] },
    autoDate: "acceptedAt",
  },
  policyGateCampaign: {
    defaults: { requiresAction: true, sendEmail: false, documents: [] },
    unique: { campaignKey: ["campaignKey"] },
  },
  notification: { defaults: { archived: false }, unique: { dedupeKey: ["dedupeKey"] } },
  emailLog: { defaults: { status: "QUEUED" }, unique: {} },
  cookieConsent: { defaults: {}, unique: {} },
  influencerProfile: { defaults: {}, unique: { userId: ["userId"] } },
  // gate-ul de conformitate influenceri (middleware enforceInfluencerComplianceGate): testele Creators rulează cu el PORNIT
  influencerComplianceGate: { defaults: { status: "PENDING", expiresAt: null }, unique: {}, autoDate: "createdAt" },
  influencerComplianceResponse: { defaults: {}, unique: { gateId: ["gateId"] } },
  // Târgul Artfest (artfestFair*.test.js)
  vendorService: { defaults: { marketplaceStatus: "ELIGIBLE" }, unique: {} },
  serviceProfile: { defaults: {}, unique: {} },
  serviceType: { defaults: {}, unique: {} },
  artfestFair: {
    defaults: { registrationOpen: true, nextVendorReturnNumber: 1, nextSaleNumber: 1, nextReturnNumber: 1, salesOpen: false, commissionBps: 1000 },
    unique: { key: ["key"] },
  },
  artfestFairRegistration: {
    defaults: {
      productTypes: [],
      cancelledAt: null,
      cancelledById: null,
      cancellationCause: null,
      cancellationReason: null,
      cancellationMessageForVendor: null,
      cancellationGoodsShipped: null,
      // regula de împărțire (DB: DEFAULT COMMISSION)
      pricingModel: "COMMISSION",
      pricingModelAcceptedAt: null,
      pricingModelTermsVersion: null,
    },
    unique: { fairId_vendorId: ["fairId", "vendorId"] },
  },
  product: { defaults: { isActive: true, isHidden: false }, unique: {} },
  artfestFairInventoryItem: {
    defaults: {
      status: "DRAFT",
      receivedQty: 0,
      rejectedQty: 0,
      rejectedReturnedQty: 0,
      soldQty: 0,
      damagedQty: 0,
      lostQty: 0,
      returnedQty: 0,
      availableQty: 0,
      isFragile: false,
      isUnique: false,
      isLimitedEdition: false,
      canBeRemade: false,
      currency: "RON",
      onlineReservationMode: "NONE",
      onlineReservedQty: 0,
      onlineReleasedQty: 0,
      onlineDeferredRestoreQty: 0,
      onlineRestoredQty: 0,
      labelPriceCents: null,
      finalPriceCents: null,
      finalPriceSetAt: null,
      finalPriceSetById: null,
      onlineReleasedAt: null,
      onlineRestoredAt: null,
      saleBlockedAt: null,
      saleBlockedReason: null,
      saleBlockedById: null,
      receivedAt: null,
      adminNotes: null,
      onlinePrevAvailability: null,
      onlinePrevReadyQty: null,
      vendorReturnReceivedQty: null,
      damagedReturnedQty: 0,
      vendorReturnConfirmedAt: null,
      closedAt: null,
    },
    unique: {
      barcode: ["barcode"],
      registrationId_productId_variantKey: ["registrationId", "productId", "variantKey"],
    },
  },
  artfestFairInventoryEvent: { defaults: {}, unique: {} },
  artfestFairStockMovement: {
    defaults: { photoUrls: [], returnLineId: null, saleLineId: null, saleReturnLineId: null },
    unique: { idempotencyKey: ["idempotencyKey"] },
  },
  artfestFairRegistrationEvent: { defaults: {}, unique: {} },
  // POS
  artfestFairDiscount: { defaults: { status: "DRAFT", fundingSource: "VENDOR", startsAt: null, endsAt: null }, unique: {} },
  artfestFairSale: {
    defaults: { status: "COMPLETED", currency: "RON", cashCents: null, cardCents: null, notes: null, voidedAt: null, voidedById: null },
    unique: {
      idempotencyKey: ["idempotencyKey"],
      receiptReference: ["receiptReference"],
      fairId_saleNumber: ["fairId", "saleNumber"],
    },
  },
  artfestFairSaleLine: {
    defaults: {
      lineDiscountCents: 0,
      artfestFundedDiscountCents: 0,
      returnedQty: 0,
      pricingModel: "COMMISSION",
      vendorBaseUnitPriceCents: null,
      priceSetManually: false,
    },
    unique: { saleId_inventoryItemId: ["saleId", "inventoryItemId"] },
  },
  artfestFairSaleLineDiscount: { defaults: {}, unique: { saleLineId: ["saleLineId"] } },
  // retururi / anulări ale vânzărilor (clienți)
  artfestFairSaleReturn: {
    defaults: { artfestFundedReversedCents: 0 },
    unique: { idempotencyKey: ["idempotencyKey"], reference: ["reference"], fairId_returnNumber: ["fairId", "returnNumber"] },
  },
  artfestFairSaleReturnLine: {
    defaults: { artfestFundedReversedCents: 0, conditionNote: null, refundResponsibility: null, responsibilityReason: null },
    unique: {},
  },
  // decontul final
  artfestFairSettlement: {
    defaults: {
      status: "DRAFT",
      currency: "RON",
      adjustmentsCents: 0,
      artfestBorneRefundCents: 0,
      carriedInCents: 0,
      previousSettlementId: null,
      finalizedAt: null,
      finalizedById: null,
      paidAt: null,
      paidById: null,
      paymentReference: null,
      documentRef: null,
      notes: null,
    },
    unique: { fairId_vendorId_sequence: ["fairId", "vendorId", "sequence"], previousSettlementId: ["previousSettlementId"] },
    autoDate: "createdAt",
  },
  artfestFairSettlementEntry: {
    defaults: { saleLineId: null, returnLineId: null },
    unique: { saleLineId: ["saleLineId"], returnLineId: ["returnLineId"] },
  },
  artfestFairSettlementAdjustment: { defaults: { vendorNote: null }, unique: {}, autoDate: "createdAt" },
  artfestFairReturn: {
    defaults: {
      status: "PREPARING",
      confirmedByAdmin: false,
      shippedAt: null,
      confirmedAt: null,
      cancelledAt: null,
      courierName: null,
      trackingNumber: null,
      shippingCostCents: null,
      adminNotes: null,
    },
    unique: { fairId_number: ["fairId", "number"] },
  },
  artfestFairReturnLine: {
    defaults: {
      qtyFromStock: 0,
      qtyRejected: 0,
      qtyDamaged: 0,
      vendorReceivedQty: null,
      vendorReceivedDamagedQty: null,
      restoreOnlineQty: null,
      onlineRestoredQty: 0,
    },
    unique: { returnId_inventoryItemId: ["returnId", "inventoryItemId"] },
  },
  // avize de însoțire (doar câmpurile citite de inventar: cantitățile avizate)
  artfestFairDeliveryNote: { defaults: { status: "ISSUED" }, unique: {} },
  artfestFairDeliveryNoteLine: { defaults: { unit: "buc" }, unique: {} },
  artfestBroadcastDelivery: {
    defaults: {
      notificationStatus: "PENDING",
      emailStatus: "PENDING",
      emailAttempts: 0,
      notificationId: null,
    },
    unique: { campaignKey_vendorId: ["campaignKey", "vendorId"], notificationId: ["notificationId"] },
  },
  // Artfest Creators (creators.routes.test.js)
  creatorProfile: {
    defaults: {
      status: "DRAFT",
      displayName: null,
      bio: null,
      avatarUrl: null,
      city: null,
      niches: [],
      preferredCategories: [],
      contentLanguages: [],
      acceptsProducts: false,
      acceptsPaid: false,
      typicalTurnaroundDays: null,
      availableForCollabs: true,
      approvedSnapshot: null,
      approvedAt: null,
      hasUnpublishedChanges: false,
      submittedAt: null,
      reviewedAt: null,
      reviewedById: null,
      moderationMessage: null,
      suspendedAt: null,
      suspendedById: null,
      suspendedReason: null,
      pausedAt: null,
      onboardingCompletedAt: null,
      tourSeenVersion: 0,
      tourSeenAt: null,
      version: 1,
    },
    unique: { influencerId: ["influencerId"], slug: ["slug"] },
  },
  creatorSocialAccount: {
    defaults: { avgViewsDeclared: null, engagementBps: null },
    unique: { profileId_platform: ["profileId", "platform"] },
  },
  creatorPortfolioItem: { defaults: { imageUrl: null, linkUrl: null, description: null, sort: 0 }, unique: {} },
  creatorOffer: {
    defaults: {
      isActive: true,
      currentVersion: 1,
      disabledByAdminAt: null,
      // moderare (migrația 20261205120000): aceleași valori implicite ca în baza de date
      reviewStatus: "PENDING",
      approvedVersion: null,
      approvedAt: null,
      submittedAt: null,
      reviewedAt: null,
      reviewedById: null,
      reviewMessage: null,
    },
    unique: {},
  },
  creatorOfferVersion: { defaults: { description: null, conditions: null, creatorFeeCents: null }, unique: { offerId_version: ["offerId", "version"] } },
  creatorProfileEvent: {
    defaults: { reason: null, before: null, after: null, emailStatus: "NONE", emailAttempts: 0, emailError: null, emailSentAt: null },
    unique: {},
  },
  // Artfest Creators 2a: colaborări în schimbul produselor (creatorCollaborations.routes.test.js)
  creatorCollaboration: {
    defaults: {
      status: "PENDING",
      compensation: "PRODUCTS",
      formats: [],
      otherFormat: null,
      notes: null,
      publishBy: null,
      awaitingReplyFrom: null,
      contentUrl: null,
      contentPlatform: null,
      contentNote: null,
      contentSubmittedAt: null,
      respondedAt: null,
      startedAt: null,
      completedAt: null,
      canceledAt: null,
      canceledByRole: null,
      closeReason: null,
      version: 1,
    },
    unique: { vendorId_requestKey: ["vendorId", "requestKey"] },
  },
  creatorCollaborationProduct: {
    defaults: { imageUrl: null, priceCents: null, currency: "RON", sort: 0 },
    unique: { collaborationId_productId: ["collaborationId", "productId"] },
  },
  creatorCollaborationEvent: {
    defaults: { actorUserId: null, fromStatus: null, toStatus: null, message: null, meta: null, emailStatus: "NONE", emailAttempts: 0, emailError: null, emailSentAt: null, emailSentTo: [] },
    unique: {},
  },
  creatorCollaborationIssue: {
    defaults: { status: "OPEN", openKey: null, resolution: null, resolvedAt: null, resolvedByUserId: null },
    unique: { openKey: ["openKey"], reporterUserId_requestKey: ["reporterUserId", "requestKey"] },
  },
  // Cereri de ofertă + vizitatori fără cont (customerRequestGuest*.test.js)
  customerRequest: {
    defaults: { userId: null, guestId: null, images: [], status: "OPEN", acceptedOfferId: null, details: null, currency: "RON" },
    unique: {},
  },
  customerRequestOffer: { defaults: { status: "SENT", images: [] }, unique: { requestId_vendorId: ["requestId", "vendorId"] } },
  customerRequestGuest: {
    defaults: { emailVerifiedAt: null, accessVersion: 0, linkedUserId: null, linkedAt: null, lastOfferEmailAt: null, lastAccessAt: null },
    unique: { email: ["email"] },
  },
  customerRequestPending: {
    defaults: { wantsAccount: false, ipHash: null, source: null, lastEmailAt: null, emailCount: 1, publishedRequestId: null, publishedAt: null },
    unique: { publishedRequestId: ["publishedRequestId"] },
  },
  customerRequestGuestToken: { defaults: { pendingId: null, usedAt: null }, unique: { tokenHash: ["tokenHash"] } },
};

const RELATIONS = {
  user: {
    UserConsent: { model: "userConsent", fk: "userId", many: true },
  },
  vendor: {
    VendorAcceptance: { model: "vendorAcceptance", fk: "vendorId", many: true },
    user: { model: "user", local: "userId", many: false },
  },
  userConsent: { user: { model: "user", local: "userId", many: false } },
  vendorAcceptance: { vendor: { model: "vendor", local: "vendorId", many: false } },
  artfestFairRegistration: { vendor: { model: "vendor", local: "vendorId", many: false } },
  vendorService: {
    profile: { model: "serviceProfile", fk: "serviceId", many: false },
    type: { model: "serviceType", local: "typeId", many: false },
    vendor: { model: "vendor", local: "vendorId", many: false },
  },
  artfestFairInventoryItem: { fair: { model: "artfestFair", local: "fairId", many: false } },
  // Creators 2a: produsele publice ale unui magazin (product.service.is.vendorId)
  product: { service: { model: "vendorService", local: "serviceId", many: false } },
  customerRequest: {
    user: { model: "user", local: "userId", many: false },
    guest: { model: "customerRequestGuest", local: "guestId", many: false },
    offers: { model: "customerRequestOffer", fk: "requestId", many: true },
  },
  customerRequestOffer: {
    vendor: { model: "vendor", local: "vendorId", many: false },
    request: { model: "customerRequest", local: "requestId", many: false },
  },
};

const isPlainObject = (v) =>
  v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

const cmp = (a, b) => {
  // null / undefined nu sunt egale cu o valoare (ca în SQL); null < "x" și null > "x" sunt ambele false în JS
  if (a == null || b == null) return a == null && b == null ? 0 : a == null ? -1 : 1;
  const av = a instanceof Date ? a.getTime() : a;
  const bv = b instanceof Date ? b.getTime() : b;
  return av < bv ? -1 : av > bv ? 1 : 0;
};

export function createFakePrisma(seed = {}) {
  const tables = {};
  for (const name of Object.keys(MODELS)) tables[name] = [];

  function relatedRows(model, row, relName) {
    const rel = RELATIONS[model]?.[relName];
    if (!rel) return null;
    if (rel.many || rel.fk) return tables[rel.model].filter((r) => r[rel.fk] === row.id);
    return tables[rel.model].filter((r) => r.id === row[rel.local]);
  }

  function matchValue(actual, cond) {
    if (!isPlainObject(cond)) return actual !== undefined && cmp(actual, cond) === 0;

    if ("path" in cond) {
      let cur = actual;
      for (const seg of cond.path) cur = cur == null ? undefined : cur[seg];
      return "equals" in cond ? cur === cond.equals : cur !== undefined;
    }

    return Object.entries(cond).every(([op, expected]) => {
      switch (op) {
        case "equals": return cmp(actual, expected) === 0;
        case "in": return expected.some((e) => cmp(actual, e) === 0);
        case "notIn": return !expected.some((e) => cmp(actual, e) === 0);
        case "not":
          // { not: null } = IS NOT NULL (cmp(0, null) ar da 0)
          if (expected === null) return actual !== null && actual !== undefined;
          return isPlainObject(expected)
            ? !matchValue(actual, expected)
            : cmp(actual, expected) !== 0;
        case "startsWith": return typeof actual === "string" && actual.startsWith(expected);
        case "contains": return typeof actual === "string" && actual.includes(expected);
        // mode: "insensitive" (Prisma) - aici doar acceptat; `contains` rămâne sensibil la majuscule
        case "mode": return true;
        case "lt": return actual != null && cmp(actual, expected) < 0;
        case "lte": return actual != null && cmp(actual, expected) <= 0;
        case "gt": return actual != null && cmp(actual, expected) > 0;
        case "gte": return actual != null && cmp(actual, expected) >= 0;
        default: throw new Error(`fakePrisma: operator nesuportat ${op}`);
      }
    });
  }

  function match(model, row, where) {
    if (!where) return true;

    return Object.entries(where).every(([key, cond]) => {
      if (key === "AND") return [].concat(cond).every((w) => match(model, row, w));
      if (key === "OR") return cond.some((w) => match(model, row, w));
      if (key === "NOT") return ![].concat(cond).some((w) => match(model, row, w));

      const rel = RELATIONS[model]?.[key];

      if (rel) {
        const rows = relatedRows(model, row, key);
        if ("some" in cond) return rows.some((r) => match(rel.model, r, cond.some));
        if ("none" in cond) return !rows.some((r) => match(rel.model, r, cond.none));
        if ("is" in cond) return rows.length > 0 && rows.every((r) => match(rel.model, r, cond.is));
        throw new Error(`fakePrisma: filtru relație nesuportat pe ${key}`);
      }

      return matchValue(row[key], cond);
    });
  }

  function project(model, row, select) {
    if (!select) return { ...row };

    const out = {};

    for (const [key, value] of Object.entries(select)) {
      if (!value) continue;

      if (key === "_count" && isPlainObject(value)) {
        out._count = Object.fromEntries(
          Object.keys(value.select || {}).map((rel) => [rel, (relatedRows(model, row, rel) || []).length])
        );
        continue;
      }

      const rel = RELATIONS[model]?.[key];

      if (rel && isPlainObject(value)) {
        let rows = relatedRows(model, row, key).filter((r) => match(rel.model, r, value.where));
        if (value.take) rows = rows.slice(0, value.take);
        const mapped = rows.map((r) => project(rel.model, r, value.select));
        out[key] = rel.many ? mapped : mapped[0] || null;
      } else {
        out[key] = row[key];
      }
    }

    return out;
  }

  // include = toate câmpurile scalare + relațiile cerute
  function selection({ select, include }, row) {
    if (select || !include) return select;
    return { ...Object.fromEntries(Object.keys(row).map((k) => [k, true])), ...include };
  }

  function sortRows(rows, orderBy) {
    if (!orderBy) return rows;
    const [[field, dir]] = Object.entries(Array.isArray(orderBy) ? orderBy[0] : orderBy);
    return [...rows].sort((a, b) => (dir === "desc" ? -1 : 1) * cmp(a[field], b[field]));
  }

  function uniqueConflict(model, data) {
    for (const fields of Object.values(MODELS[model].unique)) {
      const key = fields.map((f) => data[f]);
      if (key.some((v) => v == null)) continue;
      const clash = tables[model].find((r) => fields.every((f, i) => r[f] === key[i]));
      if (clash) return true;
    }
    return false;
  }

  function applyData(row, data) {
    for (const [key, value] of Object.entries(data || {})) {
      if (isPlainObject(value) && ("increment" in value || "decrement" in value)) {
        row[key] = (row[key] ?? 0) + (value.increment ?? 0) - (value.decrement ?? 0);
      } else {
        row[key] = value;
      }
    }
  }

  let clock = 1_700_000_000_000;

  function build(model, data) {
    const def = MODELS[model];
    // cererile / vizitatorii compară createdAt cu ora reală (limite pe 24 h)
    // colaborările Creators: dublurile de mesaje se recunosc după ora reală (fereastră de 30 s)
    const now = model.startsWith("customerRequest") || model.startsWith("creatorCollaboration") ? new Date() : new Date(clock++);
    const row = { id: nextId(model), createdAt: now, ...def.defaults, ...data };
    if (def.autoDate && !row[def.autoDate]) row[def.autoDate] = now;
    if (model.startsWith("artfest") || model.startsWith("creator")) row.updatedAt ??= now;
    if (model === "policyGateCampaign") {
      row.targetCount ??= 0;
      row.createdCount ??= 0;
      row.emailQueued ??= null;
      row.emailFailed ??= null;
    }
    if (model === "userPolicy" || model === "vendorPolicy") row.publishedAt ??= now;
    return row;
  }

  function whereUnique(model, where) {
    const table = tables[model];

    if (where.id) return table.find((r) => r.id === where.id) || null;

    for (const [name, fields] of Object.entries(MODELS[model].unique)) {
      if (where[name] !== undefined) {
        const values = isPlainObject(where[name]) ? where[name] : { [name]: where[name] };
        return table.find((r) => fields.every((f) => r[f] === values[f])) || null;
      }
    }

    return table.find((r) => match(model, r, where)) || null;
  }

  function delegate(model) {
    return {
      async findMany({ where, select, include, orderBy, take, skip } = {}) {
        let rows = sortRows(tables[model].filter((r) => match(model, r, where)), orderBy);
        if (skip) rows = rows.slice(skip);
        if (take) rows = rows.slice(0, take);
        return rows.map((r) => project(model, r, selection({ select, include }, r)));
      },
      async findFirst({ where, select, include, orderBy } = {}) {
        const rows = sortRows(tables[model].filter((r) => match(model, r, where)), orderBy);
        return rows[0] ? project(model, rows[0], selection({ select, include }, rows[0])) : null;
      },
      async findUnique({ where, select, include }) {
        const row = whereUnique(model, where);
        return row ? project(model, row, selection({ select, include }, row)) : null;
      },
      async count({ where } = {}) {
        return tables[model].filter((r) => match(model, r, where)).length;
      },
      async create({ data, select, include }) {
        const row = build(model, data);
        if (uniqueConflict(model, row)) throw Object.assign(new Error("P2002"), { code: "P2002" });
        tables[model].push(row);
        return select || include ? project(model, row, selection({ select, include }, row)) : { ...row };
      },
      async createMany({ data, skipDuplicates }) {
        let count = 0;
        for (const item of data) {
          const row = build(model, item);
          if (uniqueConflict(model, row)) {
            if (skipDuplicates) continue;
            throw Object.assign(new Error("P2002"), { code: "P2002" });
          }
          tables[model].push(row);
          count += 1;
        }
        return { count };
      },
      async update({ where, data }) {
        const row = whereUnique(model, where);
        if (!row) throw new Error(`fakePrisma: ${model} negăsit pentru update`);
        applyData(row, data);
        return { ...row };
      },
      async updateMany({ where, data }) {
        const rows = tables[model].filter((r) => match(model, r, where));
        rows.forEach((r) => applyData(r, data));
        return { count: rows.length };
      },
      async deleteMany({ where } = {}) {
        const before = tables[model].length;
        tables[model] = tables[model].filter((r) => !match(model, r, where));
        return { count: before - tables[model].length };
      },
      async upsert({ where, create, update }) {
        const row = whereUnique(model, where);
        if (row) {
          applyData(row, update);
          return { ...row };
        }
        const created = build(model, create);
        tables[model].push(created);
        return { ...created };
      },
      async groupBy({ by, where, _count }) {
        const groups = new Map();
        for (const row of tables[model].filter((r) => match(model, r, where))) {
          const key = JSON.stringify(by.map((f) => row[f]));
          if (!groups.has(key)) {
            groups.set(key, { ...Object.fromEntries(by.map((f) => [f, row[f]])), _n: 0 });
          }
          groups.get(key)._n += 1;
        }
        return [...groups.values()].map(({ _n, ...rest }) => ({
          ...rest,
          ...(_count ? { _count: { _all: _n } } : {}),
        }));
      },
    };
  }

  const prisma = { tables };
  for (const model of Object.keys(MODELS)) prisma[model] = delegate(model);

  const txContext = new AsyncLocalStorage();
  let txQueue = Promise.resolve();

  // pg_advisory_xact_lock & co.: tranzacțiile sunt deja serializate mai jos
  prisma.$executeRaw = async () => 0;

  prisma.$transaction = async (fn) => {
    if (txContext.getStore()) return fn(prisma);
    const run = txQueue.then(() => txContext.run(true, () => runTransaction(fn)));
    txQueue = run.catch(() => {});
    return run;
  };

  const runTransaction = async (fn) => {
    const snapshot = Object.fromEntries(
      Object.entries(tables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))])
    );
    try {
      return await fn(prisma);
    } catch (error) {
      for (const k of Object.keys(tables)) tables[k] = snapshot[k];
      throw error;
    }
  };

  prisma.seed = (model, rows) => {
    const out = [];
    for (const row of rows) {
      const built = build(model, row);
      tables[model].push(built);
      out.push(built);
    }
    return out;
  };

  for (const [model, rows] of Object.entries(seed)) prisma.seed(model, rows);

  return prisma;
}
