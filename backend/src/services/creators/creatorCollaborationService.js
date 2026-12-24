// backend/src/services/creators/creatorCollaborationService.js
//
// Artfest Creators 2a - cereri de colaborare ÎN SCHIMBUL PRODUSELOR (vânzător -> influencer).
//
// Reguli:
//  - doar vânzătorul (magazin activ) creează cererea, către un profil vizibil în catalog care
//    acceptă produse; produsele = produse publice ale magazinelor LUI (verificat pe server);
//  - idempotență: requestKey unic per vânzător (dublu-clic / retry => aceeași cerere) +
//    o singură cerere în așteptare per (vânzător, influencer);
//  - statusurile se schimbă DOAR prin acțiunile de mai jos (TRANSITIONS), cu versiunea văzută
//    (expectedVersion) - fără setare arbitrară a statusului;
//  - clarificările sunt mesaje în istoric (CLARIFICATION) și NU schimbă statusul;
//  - fără comision, plăți, comenzi, facturi, AWB sau adrese (CREATOR_COLLAB_RULES);
//  - fiecare acțiune = un eveniment (actor, rol, de la / la status, mesaj, dată) + notificare
//    in-app cu link direct; dedupeKey pe eveniment și destinatar => fără duplicate;
//  - evenimentele importante au și email (outbox pe eveniment: emailStatus / emailSentTo,
//    cheie de idempotență = eveniment + destinatar, reîncercare prin job). Un dublu-clic, un
//    retry sau un conflict de versiune NU creează eveniment nou => nici email nou;
//  - problemele raportate Adminului (CreatorCollaborationIssue) sunt vizibile doar raportorului
//    și Adminului; fără penalizări automate.
//
// Vizibilitate: doar vânzătorul cererii, influencerul destinatar și Adminul. Oricine altcineva
// primește 404 (nu aflăm dacă cererea există).

import { prisma } from "../../db.js";
import {
  CREATOR_COLLAB_FORMATS,
  CREATOR_COLLAB_ISSUE_CATEGORIES,
  CREATOR_COLLAB_LIMITS,
  CREATOR_COLLAB_PATHS,
  CREATOR_COLLAB_PROOF_PLATFORMS,
  CREATOR_COLLAB_RULES,
  CREATOR_COLLAB_STATUS_LABELS,
  CREATOR_EMAIL_MAX_ATTEMPTS,
} from "../../config/creators.js";
import { publicProductWhere } from "../collectionProducts.js";
import { loadVisibleCreatorProfile } from "./creatorCatalogService.js";
import { loadInfluencerAccount } from "./creatorProfileService.js";
import { CreatorError, cleanText } from "./creatorValidation.js";

const TX = { timeout: 20_000, maxWait: 10_000 };
const L = CREATOR_COLLAB_LIMITS;

export const COLLAB_TERMINAL = Object.freeze(["REJECTED", "COMPLETED", "CANCELED"]);
const OPEN = ["PENDING", "ACCEPTED", "IN_PROGRESS", "CONTENT_SUBMITTED"];
const FORMAT_VALUES = new Set(CREATOR_COLLAB_FORMATS.map((f) => f.value));
const PROOF_VALUES = new Set(CREATOR_COLLAB_PROOF_PLATFORMS.map((p) => p.value));
const labelOf = (list, value) => list.find((x) => x.value === value)?.label || value;

const invalid = (fields) => new CreatorError(400, "invalid_input", "Verifică datele completate.", { fields });
const notFound = () => new CreatorError(404, "collaboration_not_found", "Colaborarea nu există sau nu ai acces la ea.");

/* ============================== actori ============================== */

/** Vânzătorul autentificat (magazin activ, cont activ). Adminul fără magazin nu poate trimite cereri. */
export async function loadVendorAccount(db, userId) {
  if (!userId) throw new CreatorError(401, "unauthenticated", "Autentifică-te din nou.");
  const vendor = await db.vendor.findUnique({
    where: { userId },
    select: { id: true, userId: true, displayName: true, isActive: true, logoUrl: true },
  });
  if (!vendor) throw new CreatorError(403, "vendor_required", "Colaborările sunt disponibile doar pentru vânzătorii Artfest.");
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, status: true, locked: true } });
  if (vendor.isActive === false || !user || user.locked === true || (user.status && user.status !== "ACTIVE")) {
    throw new CreatorError(403, "vendor_inactive", "Magazinul tău nu este activ.");
  }
  return vendor;
}

/** Influencerul autentificat + profilul lui Creators. */
async function loadInfluencerActor(db, userId) {
  const { user, influencer } = await loadInfluencerAccount(db, userId);
  const profile = await db.creatorProfile.findUnique({ where: { influencerId: influencer.id }, select: { id: true, suspendedAt: true, slug: true } });
  if (!profile) throw new CreatorError(404, "profile_not_found", "Nu ai încă un profil Creators.");
  return { user, influencer, profile };
}

/* ============================== validare ============================== */

const REQUEST_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function dayStartUtc(date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** Validează formularul vânzătorului. Erorile sunt pe câmp (pentru afișare lângă câmpuri). */
export function validateCollaborationInput(body = {}, now = new Date()) {
  const fields = {};
  const slug = String(body.creatorSlug || "").trim().toLowerCase();
  if (!slug) fields.creatorSlug = "Alege influencerul.";

  const requestKey = String(body.requestKey || "");
  if (!REQUEST_KEY_RE.test(requestKey)) fields.requestKey = "Formular invalid. Reîncarcă pagina și încearcă din nou.";

  const rawIds = Array.isArray(body.productIds) ? body.productIds : [];
  const productIds = [...new Set(rawIds.map((id) => String(id || "").trim()).filter(Boolean))];
  if (productIds.length < L.productsMin) fields.productIds = "Alege cel puțin un produs.";
  else if (productIds.length > L.productsMax) fields.productIds = `Poți propune cel mult ${L.productsMax} produse.`;
  else if (productIds.some((id) => id.length > 64)) fields.productIds = "Produs invalid.";

  const formats = [...new Set((Array.isArray(body.formats) ? body.formats : []).map(String))];
  if (!formats.length) fields.formats = "Alege cel puțin un tip de promovare.";
  else if (formats.some((f) => !FORMAT_VALUES.has(f))) fields.formats = "Tip de promovare invalid.";

  let otherFormat = null;
  if (formats.includes("OTHER")) {
    otherFormat = cleanText(body.otherFormat || "");
    if (!otherFormat) fields.otherFormat = "Descrie formatul dorit.";
    else if (otherFormat.length > L.otherFormatMax) fields.otherFormat = `Cel mult ${L.otherFormatMax} caractere.`;
  }

  const brief = cleanText(body.brief || "", { multiline: true });
  if (brief.length < L.briefMin) fields.brief = `Descrie colaborarea și așteptările tale (minimum ${L.briefMin} de caractere).`;
  else if (brief.length > L.briefMax) fields.brief = `Cel mult ${L.briefMax} de caractere.`;

  const notes = cleanText(body.notes || "", { multiline: true }) || null;
  if (notes && notes.length > L.notesMax) fields.notes = `Cel mult ${L.notesMax} de caractere.`;

  let publishBy = null;
  const rawDate = String(body.publishBy || "").trim();
  if (!DATE_RE.test(rawDate)) fields.publishBy = "Alege termenul orientativ de publicare.";
  else {
    const d = new Date(`${rawDate}T00:00:00.000Z`);
    const days = Math.round((d.getTime() - dayStartUtc(now)) / 86_400_000);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== rawDate) fields.publishBy = "Dată invalidă.";
    else if (days < L.publishMinDays) fields.publishBy = "Termenul trebuie să fie în viitor.";
    else if (days > L.publishMaxDays) fields.publishBy = `Termenul poate fi cel mult peste ${L.publishMaxDays} de zile.`;
    else publishBy = d;
  }

  if (Object.keys(fields).length) throw invalid(fields);
  return { slug, requestKey, productIds, formats, otherFormat: otherFormat || null, brief, notes, publishBy };
}

function validateMessage(value, { required = true, max = L.messageMax, field = "message", label = "mesajul" } = {}) {
  const text = cleanText(value || "", { multiline: true });
  if (!text) {
    if (required) throw invalid({ [field]: `Scrie ${label}.` });
    return null;
  }
  if (text.length > max) throw invalid({ [field]: `Cel mult ${max} de caractere.` });
  return text;
}

function validateProof(body = {}) {
  const fields = {};
  const url = String(body.contentUrl || "").trim();
  let parsed = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!url) fields.contentUrl = "Adaugă linkul către promovarea publicată.";
  else if (!parsed || parsed.protocol !== "https:" || url.length > L.urlMax) fields.contentUrl = "Folosește un link complet, care începe cu https://.";
  const platform = String(body.contentPlatform || "");
  if (!PROOF_VALUES.has(platform)) fields.contentPlatform = "Alege platforma.";
  const note = cleanText(body.contentNote || "", { multiline: true }) || null;
  if (note && note.length > L.contentNoteMax) fields.contentNote = `Cel mult ${L.contentNoteMax} de caractere.`;
  if (Object.keys(fields).length) throw invalid(fields);
  return { contentUrl: parsed.toString(), contentPlatform: platform, contentNote: note };
}

/* ============================== produse ============================== */

/** Produsele publice (active, aprobate, magazin activ) ale vânzătorului. */
export function vendorProductsWhere(vendorId) {
  const base = publicProductWhere();
  return { ...base, service: { is: { ...base.service.is, vendorId } } };
}

const PRODUCT_SELECT = {
  id: true,
  title: true,
  images: true,
  priceCents: true,
  currency: true,
  service: { select: { title: true, profile: { select: { displayName: true } } } },
};

const productCard = (p) => ({
  id: p.id,
  title: p.title,
  imageUrl: Array.isArray(p.images) && p.images[0] ? p.images[0] : null,
  priceCents: Number.isFinite(p.priceCents) ? p.priceCents : null,
  currency: p.currency || "RON",
  storeName: p.service?.profile?.displayName || p.service?.title || null,
});

/** Selectorul de produse din formular: căutare + paginare pe server. */
export async function listVendorProductsForCollab({ userId, query = {}, db = prisma }) {
  const vendor = await loadVendorAccount(db, userId);
  const q = cleanText(String(query.q || "")).slice(0, 80);
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const pageSize = L.productSearchPageSize;
  const where = vendorProductsWhere(vendor.id);
  if (q) where.title = { contains: q, mode: "insensitive" };
  const [rows, total] = await Promise.all([
    db.product.findMany({ where, select: PRODUCT_SELECT, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    db.product.count({ where }),
  ]);
  return { items: rows.map(productCard), total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}

/* ============================== serializare ============================== */

const ROLE_LABELS = { VENDOR: "Vânzătorul", INFLUENCER: "Influencerul", ADMIN: "Echipa Artfest" };
const EVENT_LABELS = {
  CREATED: "Cerere trimisă",
  CLARIFICATION: "Mesaj de clarificare",
  ACCEPTED: "Colaborare acceptată",
  REJECTED: "Cerere refuzată",
  STARTED: "Produsele au fost trimise",
  CONTENT_SUBMITTED: "Dovada promovării a fost trimisă",
  REVISION_REQUESTED: "Completări solicitate",
  COMPLETED: "Colaborare finalizată",
  CANCELED: "Colaborare anulată",
};

/** Acțiunile permise unui rol, în statusul curent (sursa unică pentru UI și validare). */
export function collabActions(status, role) {
  const open = OPEN.includes(status);
  if (role === "INFLUENCER") {
    return {
      canAccept: status === "PENDING",
      canReject: status === "PENDING",
      canMessage: open,
      canSubmitContent: status === "ACCEPTED" || status === "IN_PROGRESS",
      canCancel: status === "ACCEPTED" || status === "IN_PROGRESS",
    };
  }
  if (role === "VENDOR") {
    return {
      canMessage: open,
      canMarkStarted: status === "ACCEPTED",
      canComplete: status === "CONTENT_SUBMITTED",
      canRequestRevision: status === "CONTENT_SUBMITTED",
      canCancel: status === "PENDING" || status === "ACCEPTED" || status === "IN_PROGRESS",
    };
  }
  if (role === "ADMIN") return { canCancel: open };
  return {};
}

function creatorPublic(profile) {
  const snap = profile?.approvedSnapshot && typeof profile.approvedSnapshot === "object" ? profile.approvedSnapshot : {};
  return { slug: profile?.slug || null, displayName: snap.displayName || "Creator Artfest", avatarUrl: snap.avatarUrl || null };
}

function storePublic(vendor) {
  return { name: vendor?.displayName || "Magazin Artfest", logoUrl: vendor?.logoUrl || null };
}

export function serializeCollaboration(c, { role, profile, vendor, events = null }) {
  const out = {
    id: c.id,
    status: c.status,
    statusLabel: CREATOR_COLLAB_STATUS_LABELS[c.status] || c.status,
    compensation: c.compensation,
    formats: (c.formats || []).map((value) => ({ value, label: value === "OTHER" && c.otherFormat ? c.otherFormat : labelOf(CREATOR_COLLAB_FORMATS, value) })),
    otherFormat: c.otherFormat || null,
    brief: c.brief,
    notes: c.notes || null,
    publishBy: c.publishBy ? new Date(c.publishBy).toISOString().slice(0, 10) : null,
    awaitingReplyFrom: c.awaitingReplyFrom || null,
    awaitingMe: role !== "ADMIN" && c.awaitingReplyFrom === role,
    content: c.contentUrl
      ? { url: c.contentUrl, platform: c.contentPlatform, platformLabel: labelOf(CREATOR_COLLAB_PROOF_PLATFORMS, c.contentPlatform), note: c.contentNote || null, submittedAt: c.contentSubmittedAt }
      : null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    respondedAt: c.respondedAt || null,
    startedAt: c.startedAt || null,
    completedAt: c.completedAt || null,
    canceledAt: c.canceledAt || null,
    canceledByRole: c.canceledByRole || null,
    closeReason: c.closeReason || null,
    version: c.version,
    products: (c.products || [])
      .slice()
      .sort((a, b) => a.sort - b.sort)
      .map((p) => ({ productId: p.productId, title: p.title, imageUrl: p.imageUrl || null, priceCents: p.priceCents ?? null, currency: p.currency || "RON" })),
    creator: creatorPublic(profile),
    store: storePublic(vendor),
    rules: { compensation: CREATOR_COLLAB_RULES.compensation, shippingPaidBy: CREATOR_COLLAB_RULES.shippingPaidBy, artfestCommission: false },
    actions: collabActions(c.status, role),
  };
  if (role === "ADMIN") Object.assign(out, { vendorId: c.vendorId, profileId: c.profileId });
  if (events) {
    out.events = events.map((e) => ({
      id: e.id,
      type: e.type,
      label: EVENT_LABELS[e.type] || e.type,
      actorRole: e.actorRole,
      actorLabel: role !== "ADMIN" && e.actorRole === role ? "Tu" : ROLE_LABELS[e.actorRole] || "Artfest",
      fromStatus: e.fromStatus || null,
      toStatus: e.toStatus || null,
      message: e.message || null,
      createdAt: e.createdAt,
      ...(role === "ADMIN" ? { actorUserId: e.actorUserId || null } : {}),
    }));
  }
  return out;
}

/* ============================== încărcare + autorizare ============================== */

async function loadParties(db, rows) {
  const profileIds = [...new Set(rows.map((r) => r.profileId))];
  const vendorIds = [...new Set(rows.map((r) => r.vendorId))];
  const [profiles, vendors] = await Promise.all([
    profileIds.length ? db.creatorProfile.findMany({ where: { id: { in: profileIds } }, select: { id: true, slug: true, approvedSnapshot: true, influencerId: true } }) : [],
    vendorIds.length ? db.vendor.findMany({ where: { id: { in: vendorIds } }, select: { id: true, displayName: true, logoUrl: true, userId: true } }) : [],
  ]);
  return { profiles: new Map(profiles.map((p) => [p.id, p])), vendors: new Map(vendors.map((v) => [v.id, v])) };
}

async function loadProducts(db, ids) {
  if (!ids.length) return new Map();
  const rows = await db.creatorCollaborationProduct.findMany({ where: { collaborationId: { in: ids } } });
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.collaborationId)) map.set(row.collaborationId, []);
    map.get(row.collaborationId).push(row);
  }
  return map;
}

/** Cine e actorul și ce colaborări îi aparțin. 404 pentru colaborările altora. */
async function resolveActor(db, { userId, role }) {
  if (role === "VENDOR") {
    const vendor = await loadVendorAccount(db, userId);
    return { role, userId, vendor, scope: { vendorId: vendor.id } };
  }
  if (role === "INFLUENCER") {
    const { profile } = await loadInfluencerActor(db, userId);
    return { role, userId, profile, scope: { profileId: profile.id } };
  }
  if (role === "ADMIN") {
    const user = await db.user.findUnique({ where: { id: userId }, select: { role: true, status: true, locked: true } });
    if (!user || user.role !== "ADMIN" || user.locked === true || (user.status && user.status !== "ACTIVE")) throw new CreatorError(403, "forbidden", "Acces interzis.");
    return { role, userId, scope: {} };
  }
  throw new CreatorError(403, "forbidden", "Acces interzis.");
}

async function loadOwned(db, actor, id) {
  const c = await db.creatorCollaboration.findUnique({ where: { id: String(id || "") } });
  if (!c) throw notFound();
  if (actor.scope.vendorId && c.vendorId !== actor.scope.vendorId) throw notFound();
  if (actor.scope.profileId && c.profileId !== actor.scope.profileId) throw notFound();
  return c;
}

async function detailFor(db, actor, c, now = new Date()) {
  // problemele raportate: părțile își văd DOAR propriile rapoarte; Adminul le vede pe toate
  const issueWhere = actor.role === "ADMIN" ? { collaborationId: c.id } : { collaborationId: c.id, reporterUserId: actor.userId };
  const [{ profiles, vendors }, products, events, issues] = await Promise.all([
    loadParties(db, [c]),
    loadProducts(db, [c.id]),
    db.creatorCollaborationEvent.findMany({ where: { collaborationId: c.id }, orderBy: { createdAt: "asc" } }),
    db.creatorCollaborationIssue.findMany({ where: issueWhere, orderBy: { createdAt: "desc" } }),
  ]);
  const out = serializeCollaboration({ ...c, products: products.get(c.id) || [] }, { role: actor.role, profile: profiles.get(c.profileId), vendor: vendors.get(c.vendorId), events });
  out.issues = issues.map((i) => serializeIssue(i, actor.role));
  if (actor.role === "VENDOR" || actor.role === "INFLUENCER") {
    const report = reportAvailability(c, issues, now);
    out.actions.canReport = report.ok;
    out.reportBlockedReason = report.ok ? null : report.reason;
  }
  return out;
}

/* ============================== probleme raportate ============================== */

const ISSUE_STATUS_LABELS = { OPEN: "În analiză la echipa Artfest", RESOLVED: "Analizată" };

function serializeIssue(i, role) {
  return {
    id: i.id,
    category: i.category,
    categoryLabel: labelOf(CREATOR_COLLAB_ISSUE_CATEGORIES, i.category),
    description: i.description,
    status: i.status,
    statusLabel: ISSUE_STATUS_LABELS[i.status] || i.status,
    reporterRole: i.reporterRole,
    reporterLabel: role !== "ADMIN" ? "Tu" : ROLE_LABELS[i.reporterRole] || i.reporterRole,
    resolution: i.resolution || null,
    resolvedAt: i.resolvedAt || null,
    createdAt: i.createdAt,
    ...(role === "ADMIN" ? { reporterUserId: i.reporterUserId, resolvedByUserId: i.resolvedByUserId || null } : {}),
  };
}

const closedAt = (c) => c.completedAt || c.canceledAt || c.respondedAt || c.updatedAt;

/** Poate partea curentă raporta o problemă acum? (ferestră după închidere + o problemă deschisă / parte) */
function reportAvailability(c, myIssues, now = new Date()) {
  if (myIssues.some((i) => i.status === "OPEN")) return { ok: false, reason: "open_issue" };
  if (myIssues.length >= L.issuesPerReporter) return { ok: false, reason: "limit" };
  if (COLLAB_TERMINAL.includes(c.status)) {
    const until = new Date(closedAt(c)).getTime() + L.issueReportDaysAfterClose * 86_400_000;
    if (now.getTime() > until) return { ok: false, reason: "window_closed" };
  }
  return { ok: true };
}

function validateIssueInput(body = {}, role) {
  const fields = {};
  const requestKey = String(body.requestKey || "");
  if (!REQUEST_KEY_RE.test(requestKey)) fields.requestKey = "Formular invalid. Reîncarcă pagina și încearcă din nou.";
  const category = String(body.category || "");
  const cat = CREATOR_COLLAB_ISSUE_CATEGORIES.find((x) => x.value === category);
  if (!cat || !cat.roles.includes(role)) fields.category = "Alege tipul problemei.";
  const description = cleanText(body.description || "", { multiline: true });
  if (description.length < L.issueDescriptionMin) fields.description = `Descrie problema (minimum ${L.issueDescriptionMin} de caractere).`;
  else if (description.length > L.issueDescriptionMax) fields.description = `Cel mult ${L.issueDescriptionMax} de caractere.`;
  if (Object.keys(fields).length) throw invalid(fields);
  return { requestKey, category, description };
}

async function notifyAdminsIssue(db, { c, issue, ctx }) {
  const admins = await db.user.findMany({ where: { role: "ADMIN", status: "ACTIVE" }, select: { id: true }, take: 50 });
  for (const admin of admins) {
    await db.notification
      .create({
        data: {
          userId: admin.id,
          type: "system",
          title: "Problemă raportată într-o colaborare Creators",
          body: `${issue.reporterRole === "VENDOR" ? ctx.storeName : ctx.creatorName} a raportat: ${labelOf(CREATOR_COLLAB_ISSUE_CATEGORIES, issue.category)}.`,
          link: CREATOR_COLLAB_PATHS.admin(c.id),
          dedupeKey: `creator_collab_issue:${issue.id}:${admin.id}`,
          meta: { kind: "creator_collab_issue_reported", collaborationId: c.id, issueId: issue.id, ctaLabel: "Vezi colaborarea" },
        },
      })
      .catch((error) => {
        if (error?.code !== "P2002") console.error("[creator-collab] notificare admin:", error?.message || error);
      });
  }
}

/**
 * Raportează o problemă Adminului (vânzător / influencer). Fără penalizări automate și fără
 * notificarea celeilalte părți; nu schimbă statusul colaborării. requestKey => idempotent.
 */
export async function reportCollaborationIssue({ userId, role, id, body = {}, db = prisma, now = new Date() }) {
  if (role !== "VENDOR" && role !== "INFLUENCER") throw new CreatorError(403, "forbidden_action", "Nu poți raporta o problemă în această colaborare.");
  const actor = await resolveActor(db, { userId, role });
  const c = await loadOwned(db, actor, id);
  const input = validateIssueInput(body, role);

  const existing = await db.creatorCollaborationIssue.findUnique({ where: { reporterUserId_requestKey: { reporterUserId: userId, requestKey: input.requestKey } } });
  if (existing) {
    if (existing.collaborationId !== c.id) throw notFound();
    return { duplicate: true, collaboration: await detailFor(db, actor, c, now) };
  }

  const mine = await db.creatorCollaborationIssue.findMany({ where: { collaborationId: c.id, reporterUserId: userId } });
  const availability = reportAvailability(c, mine, now);
  if (!availability.ok) {
    const messages = {
      open_issue: "Ai deja o problemă raportată în analiză pentru această colaborare.",
      limit: "Ai atins numărul maxim de rapoarte pentru această colaborare.",
      window_closed: `Problemele se pot raporta până la ${L.issueReportDaysAfterClose} de zile după închiderea colaborării.`,
    };
    throw new CreatorError(availability.reason === "limit" ? 429 : 409, `issue_${availability.reason}`, messages[availability.reason]);
  }

  let issue;
  try {
    issue = await db.creatorCollaborationIssue.create({
      data: {
        collaborationId: c.id,
        reporterUserId: userId,
        reporterRole: role,
        requestKey: input.requestKey,
        category: input.category,
        description: input.description,
        status: "OPEN",
        openKey: `${c.id}:${role}`,
      },
    });
  } catch (error) {
    if (error?.code !== "P2002") throw error;
    // cerere simultană: aceeași cheie => același raport; altfel există deja unul deschis
    const same = await db.creatorCollaborationIssue.findUnique({ where: { reporterUserId_requestKey: { reporterUserId: userId, requestKey: input.requestKey } } });
    if (same) return { duplicate: true, collaboration: await detailFor(db, actor, c, now) };
    throw new CreatorError(409, "issue_open_issue", "Ai deja o problemă raportată în analiză pentru această colaborare.");
  }

  const { ctx } = await loadEventContext(db, c, { actorRole: role });
  await notifyAdminsIssue(db, { c, issue, ctx });
  return { duplicate: false, collaboration: await detailFor(db, actor, c, now) };
}

/** Adminul închide o problemă cu un răspuns (obligatoriu). Raportorul primește notificare. */
export async function resolveCollaborationIssue({ userId, id, issueId, body = {}, db = prisma, now = new Date() }) {
  const actor = await resolveActor(db, { userId, role: "ADMIN" });
  const c = await loadOwned(db, actor, id);
  const resolution = validateMessage(body.resolution, { max: L.issueResolutionMax, field: "resolution", label: "răspunsul pentru cel care a raportat" });
  const issue = await db.creatorCollaborationIssue.findUnique({ where: { id: String(issueId || "") } });
  if (!issue || issue.collaborationId !== c.id) throw new CreatorError(404, "issue_not_found", "Problema nu există.");

  const updated = await db.creatorCollaborationIssue.updateMany({
    where: { id: issue.id, status: "OPEN" },
    data: { status: "RESOLVED", openKey: null, resolution, resolvedAt: now, resolvedByUserId: userId },
  });
  if (updated.count !== 1) throw new CreatorError(409, "issue_already_resolved", "Problema a fost deja închisă.");

  await db.notification
    .create({
      data: {
        userId: issue.reporterUserId,
        vendorId: issue.reporterRole === "VENDOR" ? c.vendorId : null,
        type: "system",
        title: "Echipa Artfest a analizat problema raportată",
        body: resolution.length > 300 ? `${resolution.slice(0, 300)}…` : resolution,
        link: linkFor(issue.reporterRole, c.id),
        dedupeKey: `creator_collab_issue_resolved:${issue.id}`,
        meta: { kind: "creator_collab_issue_resolved", collaborationId: c.id, issueId: issue.id, ctaLabel: "Vezi colaborarea" },
      },
    })
    .catch((error) => {
      if (error?.code !== "P2002") console.error("[creator-collab] notificare rezolvare:", error?.message || error);
    });
  return detailFor(db, actor, c, now);
}

/* ============================== notificări ============================== */

const NOTIFY = {
  CREATED: { to: ["INFLUENCER"], title: "Cerere nouă de colaborare", body: (c) => `${c.storeName} îți propune o colaborare în schimbul produselor.` },
  CLARIFICATION: { to: "OTHER", title: "Mesaj nou într-o colaborare", body: (c) => `${c.fromLabel} a trimis un mesaj de clarificare.` },
  ACCEPTED: { to: ["VENDOR"], title: "Colaborare acceptată", body: (c) => `${c.creatorName} a acceptat colaborarea propusă.` },
  REJECTED: { to: ["VENDOR"], title: "Cerere de colaborare refuzată", body: (c) => `${c.creatorName} a refuzat cererea de colaborare.` },
  STARTED: { to: ["INFLUENCER"], title: "Produsele au fost trimise", body: (c) => `${c.storeName} a marcat produsele pentru colaborare ca trimise.` },
  CONTENT_SUBMITTED: { to: ["VENDOR"], title: "Promovarea a fost publicată", body: (c) => `${c.creatorName} a trimis linkul promovării. Verifică și confirmă finalizarea.` },
  REVISION_REQUESTED: { to: ["INFLUENCER"], title: "Completări solicitate", body: (c) => `${c.storeName} a cerut completări pentru promovare.` },
  COMPLETED: { to: ["INFLUENCER"], title: "Colaborare finalizată", body: (c) => `${c.storeName} a confirmat finalizarea colaborării. Mulțumim!` },
  CANCELED: { to: "OTHER", title: "Colaborare anulată", body: (c) => `${c.fromLabel} a anulat colaborarea.` },
};

/** Destinatarii unui eveniment (roluri), fără actor. Anularea de către Admin => ambele părți. */
function recipientRoles(to, event) {
  if (to !== "OTHER") return to;
  if (event.actorRole === "ADMIN") return ["VENDOR", "INFLUENCER"];
  return [event.actorRole === "VENDOR" ? "INFLUENCER" : "VENDOR"];
}

async function loadEventContext(db, c, event) {
  const { profiles, vendors } = await loadParties(db, [c]);
  const profile = profiles.get(c.profileId);
  const vendor = vendors.get(c.vendorId);
  const influencer = profile ? await db.influencerProfile.findUnique({ where: { id: profile.influencerId }, select: { userId: true } }) : null;
  const ctx = {
    storeName: storePublic(vendor).name,
    creatorName: creatorPublic(profile).displayName,
    fromLabel: event.actorRole === "VENDOR" ? storePublic(vendor).name : event.actorRole === "INFLUENCER" ? creatorPublic(profile).displayName : "Echipa Artfest",
  };
  const userIdFor = (role) => (role === "VENDOR" ? vendor?.userId : influencer?.userId) || null;
  return { vendor, ctx, userIdFor };
}

const linkFor = (role, id) => (role === "VENDOR" ? CREATOR_COLLAB_PATHS.vendor(id) : CREATOR_COLLAB_PATHS.influencer(id));

/** Notificări in-app pentru un eveniment. Idempotent: dedupeKey = eveniment + destinatar. */
export async function notifyCollaborationEvent({ db = prisma, collaboration: c, event, logger = console }) {
  const spec = NOTIFY[event.type];
  if (!spec) return 0;
  const { vendor, ctx, userIdFor } = await loadEventContext(db, c, event);
  let sent = 0;
  for (const role of recipientRoles(spec.to, event)) {
    const userId = userIdFor(role);
    if (!userId || userId === event.actorUserId) continue;
    try {
      await db.notification.create({
        data: {
          userId,
          vendorId: role === "VENDOR" ? vendor.id : null,
          type: "system",
          title: spec.title,
          body: spec.body(ctx),
          link: linkFor(role, c.id),
          dedupeKey: `creator_collab:${event.id}:${userId}`,
          meta: { kind: `creator_collab_${event.type.toLowerCase()}`, collaborationId: c.id, status: c.status, ctaLabel: "Vezi colaborarea" },
        },
      });
      sent += 1;
    } catch (error) {
      if (error?.code === "P2002") continue; // deja trimisă (retry)
      logger.error?.("[creator-collab] notification failed:", c.id, error?.message || error);
    }
  }
  return sent;
}

/* ============================== emailuri (outbox pe eveniment) ============================== */

// Ce eveniment are email și către cine. STARTED / REVISION_REQUESTED rămân doar în aplicație.
const EMAIL_TO = {
  CREATED: ["INFLUENCER"],
  ACCEPTED: ["VENDOR"],
  REJECTED: ["VENDOR"],
  CLARIFICATION: "OTHER",
  CONTENT_SUBMITTED: ["VENDOR"],
  COMPLETED: ["INFLUENCER"],
  CANCELED: "OTHER",
};

/** Valoarea emailStatus la crearea evenimentului (în aceeași tranzacție). */
export const emailStatusFor = (type) => (EMAIL_TO[type] ? "PENDING" : "NONE");

const errCode = (error) => String(error?.code || error?.name || "send_failed").slice(0, 200);

/*
 * Trimite emailurile unui eveniment. „Revendicarea” e condiționată pe emailAttempts (două rulări
 * simultane nu trimit de două ori), destinatarii deja serviți stau în emailSentTo, iar cheia de
 * idempotență a providerului = eveniment + destinatar.
 */
export async function deliverCollaborationEventEmail({ eventId, db = prisma, mailer = null, now = new Date(), logger = console }) {
  const event = await db.creatorCollaborationEvent.findUnique({ where: { id: eventId } });
  if (!event || !EMAIL_TO[event.type] || !["PENDING", "FAILED"].includes(event.emailStatus)) return null;
  if (event.emailAttempts >= CREATOR_EMAIL_MAX_ATTEMPTS) return null;

  const claimed = await db.creatorCollaborationEvent.updateMany({
    where: { id: event.id, emailStatus: event.emailStatus, emailAttempts: event.emailAttempts },
    data: { emailAttempts: event.emailAttempts + 1 },
  });
  if (claimed.count !== 1) return null;

  const c = await db.creatorCollaboration.findUnique({ where: { id: event.collaborationId } });
  if (!c) return null;

  // clarificări: cel mult un email la N minute către același destinatar (aceeași direcție);
  // notificarea in-app există oricum pentru fiecare mesaj
  if (event.type === "CLARIFICATION") {
    const since = new Date(now.getTime() - L.clarificationEmailThrottleMinutes * 60_000);
    const recent = await db.creatorCollaborationEvent.findFirst({
      where: { collaborationId: c.id, type: "CLARIFICATION", actorRole: event.actorRole, emailStatus: "SENT", emailSentAt: { gte: since }, id: { not: event.id } },
      select: { id: true },
    });
    if (recent) {
      await db.creatorCollaborationEvent.updateMany({ where: { id: event.id }, data: { emailStatus: "NONE", emailError: "throttled" } });
      return { status: "THROTTLED" };
    }
  }

  const { ctx, userIdFor } = await loadEventContext(db, c, event);
  const already = new Set(event.emailSentTo || []);
  const sentTo = [...already];
  let failed = null;
  let deliverable = 0;
  const send = mailer || (await import("../../lib/mailer.js")).sendCreatorCollaborationEmail;

  for (const role of recipientRoles(EMAIL_TO[event.type], event)) {
    const userId = userIdFor(role);
    if (!userId || userId === event.actorUserId) continue;
    const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, email: true, firstName: true, status: true, locked: true } });
    // cont inexistent / blocat / dezactivat => fără email (notificarea in-app rămâne)
    if (!user?.email || user.locked === true || (user.status && user.status !== "ACTIVE")) continue;
    deliverable += 1;
    if (already.has(userId)) continue;
    try {
      await send({
        to: user.email,
        toName: user.firstName || null,
        userId: user.id,
        idempotencyKey: `creator_collab_email:${event.id}:${user.id}`,
        type: event.type,
        recipientName: role === "VENDOR" ? ctx.storeName : ctx.creatorName,
        storeName: ctx.storeName,
        creatorName: ctx.creatorName,
        fromLabel: ctx.fromLabel,
        statusLabel: CREATOR_COLLAB_STATUS_LABELS[c.status] || "",
        message: event.message || null,
        path: linkFor(role, c.id),
      });
      sentTo.push(user.id);
    } catch (error) {
      failed = errCode(error);
      logger.error?.("[creator-collab] email failed:", event.id, failed);
    }
  }

  const data = failed
    ? { emailStatus: "FAILED", emailError: failed, emailSentTo: sentTo }
    : deliverable
      ? { emailStatus: "SENT", emailSentAt: now, emailError: null, emailSentTo: sentTo }
      : { emailStatus: "NONE", emailError: "no_recipient" };
  await db.creatorCollaborationEvent.updateMany({ where: { id: event.id }, data });
  return { status: data.emailStatus, sentTo };
}

// job: reia emailurile eșuate / rămase PENDING (ex. restart între commit și trimitere)
export async function retryCreatorCollaborationEmails({ db = prisma, mailer = null, now = new Date(), olderThanMs = 2 * 60 * 1000 } = {}) {
  const rows = await db.creatorCollaborationEvent.findMany({
    where: { emailStatus: { in: ["PENDING", "FAILED"] }, emailAttempts: { lt: CREATOR_EMAIL_MAX_ATTEMPTS }, createdAt: { lt: new Date(now.getTime() - olderThanMs) } },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  const results = [];
  for (const row of rows) results.push(await deliverCollaborationEventEmail({ eventId: row.id, db, mailer, now }));
  return results.filter(Boolean);
}

/** După commit: notificare in-app + email. Erorile nu afectează acțiunea deja salvată. */
async function afterEvent(db, c, event) {
  await notifyCollaborationEvent({ db, collaboration: c, event });
  await deliverCollaborationEventEmail({ eventId: event.id, db }).catch((error) => console.error("[creator-collab] email:", error?.message || error));
}

/* ============================== creare ============================== */

export async function createCollaboration({ userId, body = {}, db = prisma, now = new Date() }) {
  const vendor = await loadVendorAccount(db, userId);
  const input = validateCollaborationInput(body, now);

  // retry / dublu-clic: aceeași cheie => aceeași cerere, fără duplicat și fără notificare nouă
  const existing = await db.creatorCollaboration.findUnique({ where: { vendorId_requestKey: { vendorId: vendor.id, requestKey: input.requestKey } } });
  if (existing) return { duplicate: true, collaboration: await detailFor(db, { role: "VENDOR", userId, scope: { vendorId: vendor.id } }, existing) };

  const target = await loadVisibleCreatorProfile({ db, slug: input.slug });
  if (!target) throw new CreatorError(404, "creator_not_found", "Profilul nu există sau nu mai este disponibil.", { fields: { creatorSlug: "Influencerul nu mai este disponibil pentru colaborări." } });
  if (!target.profile.acceptsProducts) {
    throw new CreatorError(409, "products_not_accepted", "Acest influencer nu acceptă momentan colaborări în schimbul produselor.");
  }
  if (target.user?.id === vendor.userId) throw new CreatorError(409, "self_collaboration", "Nu poți trimite o cerere propriului profil.");

  const pendingSame = await db.creatorCollaboration.findFirst({ where: { vendorId: vendor.id, profileId: target.profile.id, status: "PENDING" }, select: { id: true } });
  if (pendingSame) {
    throw new CreatorError(409, "already_pending", "Ai deja o cerere în așteptare către acest influencer.", { collaborationId: pendingSame.id });
  }
  const openCount = await db.creatorCollaboration.count({ where: { vendorId: vendor.id, status: "PENDING" } });
  if (openCount >= L.openPendingPerVendor) {
    throw new CreatorError(429, "too_many_pending", `Ai deja ${L.openPendingPerVendor} cereri în așteptare. Așteaptă răspunsurile înainte să trimiți altele.`);
  }

  const products = await db.product.findMany({ where: { ...vendorProductsWhere(vendor.id), id: { in: input.productIds } }, select: PRODUCT_SELECT });
  if (products.length !== input.productIds.length) {
    throw invalid({ productIds: "Poți propune doar produse active și publicate din magazinul tău." });
  }
  const byId = new Map(products.map((p) => [p.id, productCard(p)]));

  let created;
  try {
    created = await db.$transaction(async (tx) => {
      const c = await tx.creatorCollaboration.create({
        data: {
          profileId: target.profile.id,
          vendorId: vendor.id,
          createdByUserId: userId,
          requestKey: input.requestKey,
          status: "PENDING",
          compensation: CREATOR_COLLAB_RULES.compensation,
          formats: input.formats,
          otherFormat: input.otherFormat,
          brief: input.brief,
          notes: input.notes,
          publishBy: input.publishBy,
        },
      });
      await tx.creatorCollaborationProduct.createMany({
        data: input.productIds.map((id, sort) => {
          const p = byId.get(id);
          return { collaborationId: c.id, productId: id, title: String(p.title || "").slice(0, 300), imageUrl: p.imageUrl ? String(p.imageUrl).slice(0, 1000) : null, priceCents: p.priceCents, currency: p.currency, sort };
        }),
      });
      const event = await tx.creatorCollaborationEvent.create({
        data: { collaborationId: c.id, type: "CREATED", actorUserId: userId, actorRole: "VENDOR", toStatus: "PENDING", meta: { productIds: input.productIds }, emailStatus: emailStatusFor("CREATED") },
      });
      return { c, event };
    }, TX);
  } catch (error) {
    if (error?.code === "P2002") {
      // două cereri simultane cu aceeași cheie: a câștigat cealaltă
      const winner = await db.creatorCollaboration.findUnique({ where: { vendorId_requestKey: { vendorId: vendor.id, requestKey: input.requestKey } } });
      if (winner) return { duplicate: true, collaboration: await detailFor(db, { role: "VENDOR", userId, scope: { vendorId: vendor.id } }, winner) };
    }
    throw error;
  }

  await afterEvent(db, created.c, created.event);
  return { duplicate: false, collaboration: await detailFor(db, { role: "VENDOR", userId, scope: { vendorId: vendor.id } }, created.c) };
}

/* ============================== listă + detaliu ============================== */

export async function listCollaborations({ userId, role, query = {}, db = prisma }) {
  const actor = await resolveActor(db, { userId, role });
  const pageSize = Math.min(Math.max(Number.parseInt(query.pageSize, 10) || L.pageSizeDefault, 1), L.pageSizeMax);
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const where = { ...actor.scope };
  const status = String(query.status || "");
  if (status === "open") where.status = { in: OPEN };
  else if (status === "closed") where.status = { in: COLLAB_TERMINAL };
  else if (status && CREATOR_COLLAB_STATUS_LABELS[status]) where.status = status;
  else if (status) throw invalid({ status: "Filtru invalid." });
  if (query.awaiting === "me" && role !== "ADMIN") where.awaitingReplyFrom = role;
  if (role === "ADMIN" && query.issues === "open") {
    const open = await db.creatorCollaborationIssue.findMany({ where: { status: "OPEN" }, select: { collaborationId: true }, take: 1000 });
    where.id = { in: [...new Set(open.map((i) => i.collaborationId))] };
  }

  const [rows, total] = await Promise.all([
    db.creatorCollaboration.findMany({ where, orderBy: { updatedAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    db.creatorCollaboration.count({ where }),
  ]);
  const [{ profiles, vendors }, products] = await Promise.all([loadParties(db, rows), loadProducts(db, rows.map((r) => r.id))]);
  const items = rows.map((c) => serializeCollaboration({ ...c, products: products.get(c.id) || [] }, { role, profile: profiles.get(c.profileId), vendor: vendors.get(c.vendorId) }));
  if (role === "ADMIN" && rows.length) {
    const open = await db.creatorCollaborationIssue.findMany({ where: { status: "OPEN", collaborationId: { in: rows.map((r) => r.id) } }, select: { collaborationId: true } });
    for (const item of items) item.openIssues = open.filter((i) => i.collaborationId === item.id).length;
  }

  // contoare pentru filtre (din același scope): ce așteaptă o reacție de la mine
  const counts = {};
  if (role === "INFLUENCER") counts.pending = await db.creatorCollaboration.count({ where: { ...actor.scope, status: "PENDING" } });
  if (role === "VENDOR") counts.toReview = await db.creatorCollaboration.count({ where: { ...actor.scope, status: "CONTENT_SUBMITTED" } });
  if (role === "ADMIN") counts.openIssues = await db.creatorCollaborationIssue.count({ where: { status: "OPEN" } });
  if (role !== "ADMIN") counts.awaitingMe = await db.creatorCollaboration.count({ where: { ...actor.scope, status: { in: OPEN }, awaitingReplyFrom: role } });

  return { items, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)), counts };
}

export async function getCollaboration({ userId, role, id, db = prisma }) {
  const actor = await resolveActor(db, { userId, role });
  const c = await loadOwned(db, actor, id);
  return detailFor(db, actor, c);
}

/* ============================== tranziții ============================== */

// reason: "required" | "optional" | null; role: cine are voie
const TRANSITIONS = {
  accept: { roles: ["INFLUENCER"], from: ["PENDING"], to: "ACCEPTED", event: "ACCEPTED" },
  reject: { roles: ["INFLUENCER"], from: ["PENDING"], to: "REJECTED", event: "REJECTED", reason: "optional" },
  start: { roles: ["VENDOR"], from: ["ACCEPTED"], to: "IN_PROGRESS", event: "STARTED" },
  "submit-content": { roles: ["INFLUENCER"], from: ["ACCEPTED", "IN_PROGRESS"], to: "CONTENT_SUBMITTED", event: "CONTENT_SUBMITTED", proof: true },
  "request-revision": { roles: ["VENDOR"], from: ["CONTENT_SUBMITTED"], to: "IN_PROGRESS", event: "REVISION_REQUESTED", reason: "required" },
  complete: { roles: ["VENDOR"], from: ["CONTENT_SUBMITTED"], to: "COMPLETED", event: "COMPLETED" },
  cancel: {
    roles: ["VENDOR", "INFLUENCER", "ADMIN"],
    from: { VENDOR: ["PENDING", "ACCEPTED", "IN_PROGRESS"], INFLUENCER: ["ACCEPTED", "IN_PROGRESS"], ADMIN: OPEN },
    to: "CANCELED",
    event: "CANCELED",
    // retragerea unei cereri încă neacceptate nu cere motiv; după acceptare, da
    reason: (role, status) => (role === "VENDOR" && status === "PENDING" ? "optional" : "required"),
  },
};

export const COLLAB_ACTIONS = Object.freeze(Object.keys(TRANSITIONS));

export async function transitionCollaboration({ userId, role, id, action, body = {}, db = prisma, now = new Date() }) {
  const spec = TRANSITIONS[action];
  if (!spec) throw new CreatorError(404, "unknown_action", "Acțiune necunoscută.");
  const actor = await resolveActor(db, { userId, role });
  if (!spec.roles.includes(role)) throw new CreatorError(403, "forbidden_action", "Nu poți face această acțiune.");

  const expectedVersion = Number(body.expectedVersion);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new CreatorError(400, "expected_version_required", "Reîncarcă pagina și încearcă din nou.");
  }

  const result = await db.$transaction(async (tx) => {
    const c = await loadOwned(tx, actor, id);
    const allowedFrom = Array.isArray(spec.from) ? spec.from : spec.from[role] || [];
    if (!allowedFrom.includes(c.status)) {
      throw new CreatorError(409, "invalid_transition", "Acțiunea nu mai este disponibilă pentru această colaborare.", { currentStatus: c.status });
    }
    if (c.version !== expectedVersion) {
      throw new CreatorError(409, "version_conflict", "Colaborarea a fost actualizată între timp. Reîncarcă pagina.", { currentStatus: c.status });
    }

    const reasonMode = typeof spec.reason === "function" ? spec.reason(role, c.status) : spec.reason;
    const message = reasonMode ? validateMessage(body.reason, { required: reasonMode === "required", max: L.reasonMax, field: "reason", label: "motivul" }) : null;
    const proof = spec.proof ? validateProof(body) : null;

    // acceptarea: profilul nesuspendat și magazinul încă activ
    if (action === "accept") {
      if (actor.profile?.suspendedAt) throw new CreatorError(409, "profile_unavailable", "Profilul tău Creators este suspendat.");
      const vendor = await tx.vendor.findUnique({ where: { id: c.vendorId }, select: { isActive: true, userId: true } });
      if (!vendor || vendor.isActive === false) throw new CreatorError(409, "vendor_unavailable", "Magazinul nu mai este activ pe Artfest.");
      if (vendor.userId === userId) throw new CreatorError(409, "self_collaboration", "Nu poți accepta propria cerere.");
    }

    const data = { status: spec.to, version: { increment: 1 }, awaitingReplyFrom: null };
    if (action === "accept" || action === "reject") data.respondedAt = now;
    if (action === "start") data.startedAt = now;
    if (action === "complete") data.completedAt = now;
    if (action === "reject") data.closeReason = message;
    if (action === "cancel") Object.assign(data, { canceledAt: now, canceledByRole: role, closeReason: message });
    if (proof) Object.assign(data, proof, { contentSubmittedAt: now });
    if (action === "submit-content" && !c.startedAt) data.startedAt = now;

    const updated = await tx.creatorCollaboration.updateMany({ where: { id: c.id, status: c.status, version: c.version }, data });
    if (updated.count !== 1) throw new CreatorError(409, "version_conflict", "Colaborarea a fost actualizată între timp. Reîncarcă pagina.");

    const event = await tx.creatorCollaborationEvent.create({
      data: {
        collaborationId: c.id,
        type: spec.event,
        actorUserId: userId,
        actorRole: role,
        fromStatus: c.status,
        toStatus: spec.to,
        message: message || proof?.contentNote || null,
        emailStatus: emailStatusFor(spec.event),
        // Json opțional: fără valoare => câmp omis (Prisma nu acceptă null simplu pe Json)
        ...(proof ? { meta: { contentUrl: proof.contentUrl, contentPlatform: proof.contentPlatform } } : {}),
      },
    });
    const fresh = await tx.creatorCollaboration.findUnique({ where: { id: c.id } });
    return { c: fresh, event };
  }, TX);

  await afterEvent(db, result.c, result.event);
  return detailFor(db, actor, result.c);
}

/* ============================== clarificări ============================== */

/** Mesaj de clarificare: NU schimbă statusul; marchează cine trebuie să răspundă. */
export async function postCollaborationMessage({ userId, role, id, body = {}, db = prisma, now = new Date() }) {
  if (role !== "VENDOR" && role !== "INFLUENCER") throw new CreatorError(403, "forbidden_action", "Nu poți trimite mesaje în această colaborare.");
  const actor = await resolveActor(db, { userId, role });
  const message = validateMessage(body.message);

  const result = await db.$transaction(async (tx) => {
    const c = await loadOwned(tx, actor, id);
    if (!OPEN.includes(c.status)) throw new CreatorError(409, "invalid_transition", "Colaborarea este închisă.", { currentStatus: c.status });

    const mine = await tx.creatorCollaborationEvent.findMany({ where: { collaborationId: c.id, type: "CLARIFICATION" }, orderBy: { createdAt: "desc" } });
    // dublu-clic / retry: același mesaj de la același actor în ultimele 30 s => fără duplicat
    const last = mine.find((e) => e.actorUserId === userId);
    if (last && last.message === message && now.getTime() - new Date(last.createdAt).getTime() < 30_000) return { c, event: null };
    if (mine.length >= L.messagesMax) throw new CreatorError(429, "too_many_messages", "Ați atins numărul maxim de mesaje pentru această colaborare.");

    await tx.creatorCollaboration.updateMany({ where: { id: c.id, status: { in: OPEN } }, data: { awaitingReplyFrom: role === "VENDOR" ? "INFLUENCER" : "VENDOR" } });
    const event = await tx.creatorCollaborationEvent.create({
      data: { collaborationId: c.id, type: "CLARIFICATION", actorUserId: userId, actorRole: role, message, emailStatus: emailStatusFor("CLARIFICATION") },
    });
    const fresh = await tx.creatorCollaboration.findUnique({ where: { id: c.id } });
    return { c: fresh, event };
  }, TX);

  if (result.event) await afterEvent(db, result.c, result.event);
  return detailFor(db, actor, result.c);
}

/* ============================== opțiuni pentru formulare ============================== */

export function collaborationOptions() {
  return {
    formats: CREATOR_COLLAB_FORMATS,
    proofPlatforms: CREATOR_COLLAB_PROOF_PLATFORMS,
    statuses: Object.entries(CREATOR_COLLAB_STATUS_LABELS).map(([value, label]) => ({ value, label })),
    limits: L,
    rules: CREATOR_COLLAB_RULES,
    issueCategories: CREATOR_COLLAB_ISSUE_CATEGORIES.map(({ value, label, roles }) => ({ value, label, roles })),
  };
}
