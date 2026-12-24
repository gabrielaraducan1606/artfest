// backend/src/services/ownAttribution.js
//
// „Al cui este clientul” - separat pentru fiecare vânzător (și magazin), nu o sursă globală.
//
// Reguli:
//  1. Doar o sursă PROPRIE explicită creează atribuirea: linkul cu ?ref= al magazinului, iar în
//     viitor domeniul lui. Codul de reducere, colecția și campania dau reducerea, nu clientul.
//  2. O atribuire valabilă nu e ștearsă de nimic: marketplace, alte magazine, revenire directă,
//     publicitate Artfest, linkul altui vânzător. Expiră singură; o nouă vizită proprie o prelungește.
//  3. Clientul adus de publicitatea Artfest nu devine al magazinului în același parcurs
//     (artfestJourneyMs); la fel dacă linkul unui influencer a fost primul.
//  4. Influencerul care vine DUPĂ o atribuire proprie rămâne pe comandă și e plătit din comisionul
//     Artfest rămas, dar procentul e cel de comandă proprie.
//
// Păstrare: rândurile stau pe server, pe cont („u:”) și / sau pe vizitator („v:”, hash-ul unui id
// aleator din cookie httpOnly). Se scriu doar cu consimțământul „Atribuire recomandări” (frontend).
// Fără consimțământ rămân codurile din navigarea curentă, trimise la checkout, cu aceleași reguli.
//
// Din client vin doar coduri și momente; vânzătorul, sursa, durata și procentul le stabilește serverul.

import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { prisma as defaultPrisma } from "../db.js";
import { ownAttributionConfig } from "../config/ownAttribution.js";
import { ATTRIBUTION_SOURCES } from "./commissionSnapshot.js";
import { normalizeReferralCodes } from "./referralAttribution.js";

export const ATTRIBUTION_COOKIE = "af_attr";
const COOKIE_AUDIENCE = "own-attribution";

// codurile din navigarea curentă sunt acceptate cel mult atât de vechi (ca la ?ref= de azi)
const MAX_REQUEST_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const toMs = (value) => (value instanceof Date ? value.getTime() : Number(value) || null);

// moment trimis de client -> limitat la [acum - 7 zile, acum]; lipsă -> null
function clampPast(value, now) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(now, Math.max(now - MAX_REQUEST_AGE_MS, ms));
}

/* ---------- vizitatorul (cookie semnat) ---------- */

export function readAttributionCookie(req) {
  try {
    const payload = jwt.verify(req?.cookies?.[ATTRIBUTION_COOKIE] || "", process.env.JWT_SECRET, {
      audience: COOKIE_AUDIENCE,
    });
    return { visitorId: typeof payload.v === "string" ? payload.v : null, adAt: Number(payload.ad) || null };
  } catch {
    return { visitorId: null, adAt: null };
  }
}

function cookieOptions(req) {
  const secure = String(req.headers?.["x-forwarded-proto"] || "").toLowerCase() === "https" || !!req.secure;
  return { httpOnly: true, secure, sameSite: secure ? "None" : "Lax", path: "/api" };
}

export function setAttributionCookie(req, res, { visitorId, adAt }, config = ownAttributionConfig()) {
  const token = jwt.sign({ v: visitorId, ...(adAt ? { ad: adAt } : {}) }, process.env.JWT_SECRET, {
    audience: COOKIE_AUDIENCE,
    expiresIn: Math.floor(config.windowMs / 1000),
  });
  res.cookie(ATTRIBUTION_COOKIE, token, { ...cookieOptions(req), maxAge: config.windowMs });
}

export function clearAttributionCookie(req, res) {
  res.clearCookie(ATTRIBUTION_COOKIE, cookieOptions(req));
}

export const newVisitorId = () => crypto.randomUUID();

const visitorKey = (visitorId) => `v:${crypto.createHash("sha256").update(visitorId).digest("hex")}`;
const userKey = (userId) => `u:${userId}`;

function ownersOf({ visitorId, userId }) {
  return [
    ...(userId ? [{ ownerKey: userKey(userId), userId: String(userId) }] : []),
    ...(visitorId ? [{ ownerKey: visitorKey(visitorId), userId: null }] : []),
  ];
}

/* ---------- reguli ---------- */

/** Vizita proprie face parte din parcursul început de un click pe publicitatea Artfest? */
export function isInArtfestJourney(touchAt, adTimes, journeyMs) {
  return adTimes.some((adAt) => adAt && adAt <= touchAt && touchAt - adAt < journeyMs);
}

/* ---------- scriere ---------- */

// tabelul lipsește (migrația neaplicată) -> fără persistență
const isMissingTable = (error) => error?.code === "P2021";

async function saveTouch(db, owner, touch, { adTimes, config }) {
  const key = { ownerKey: owner.ownerKey, vendorId: touch.vendorId, storeKey: touch.storeKey || "" };
  const where = { ownerKey_vendorId_storeKey: key };
  const at = new Date(touch.at);
  const expiresAt = new Date(touch.at + config.windowMs);

  const existing = await db.customerVendorAttribution.findUnique({ where });

  if (existing && toMs(existing.expiresAt) > touch.at) {
    // deja client al magazinului: doar prelungire, data primei vizite rămâne
    if (toMs(existing.lastTouchAt) < touch.at) {
      await db.customerVendorAttribution.update({ where, data: { lastTouchAt: at, expiresAt } });
    }
    return;
  }

  if (isInArtfestJourney(touch.at, adTimes, config.artfestJourneyMs)) return;

  const data = { source: touch.source, firstTouchAt: at, lastTouchAt: at, expiresAt };
  await db.customerVendorAttribution.upsert({ where, create: { ...key, userId: owner.userId, ...data }, update: data });
}

/** Vizitatorul se autentifică: atribuirile lui valabile trec și pe cont, cu datele lor inițiale. */
async function copyVisitorToUser(db, { visitorId, userId, now }) {
  const rows = await db.customerVendorAttribution.findMany({
    where: { ownerKey: visitorKey(visitorId), expiresAt: { gt: new Date(now) } },
  });

  for (const row of rows) {
    const key = { ownerKey: userKey(userId), vendorId: row.vendorId, storeKey: row.storeKey };
    const where = { ownerKey_vendorId_storeKey: key };
    const existing = await db.customerVendorAttribution.findUnique({ where });

    if (existing && toMs(existing.expiresAt) >= toMs(row.expiresAt)) continue;

    const { source, firstTouchAt } = existing && toMs(existing.expiresAt) > now ? existing : row;
    const data = { source, firstTouchAt, lastTouchAt: row.lastTouchAt, expiresAt: row.expiresAt };
    await db.customerVendorAttribution.upsert({ where, create: { ...key, userId: String(userId), ...data }, update: data });
  }
}

/**
 * Salvează vizitele proprii VALIDATE ({ vendorId, storeKey?, source, at }) pe cont și vizitator.
 * @returns {Promise<boolean>} false = persistența nu e disponibilă
 */
export async function recordOwnTouches({
  visitorId = null,
  userId = null,
  touches = [],
  adTimes = [],
  db = defaultPrisma,
  now = Date.now(),
  config = ownAttributionConfig(),
}) {
  if (!db.customerVendorAttribution) return false;

  const owners = ownersOf({ visitorId, userId });

  try {
    if (visitorId && userId) await copyVisitorToUser(db, { visitorId, userId, now });

    for (const owner of owners) {
      for (const touch of touches) await saveTouch(db, owner, touch, { adTimes, config });
    }

    // expirate (ale oricui): nu mai au niciun rol, nu le păstrăm
    await db.customerVendorAttribution.deleteMany({ where: { expiresAt: { lte: new Date(now) } } });
    return true;
  } catch (error) {
    if (isMissingTable(error)) return false;
    throw error;
  }
}

/** Retragerea consimțământului: se șterge tot ce s-a reținut. */
export async function forgetOwnAttributions({ visitorId, userId, db = defaultPrisma }) {
  const owners = ownersOf({ visitorId, userId });
  if (!owners.length || !db.customerVendorAttribution) return;

  try {
    await db.customerVendorAttribution.deleteMany({ where: { ownerKey: { in: owners.map((o) => o.ownerKey) } } });
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
}

/* ---------- surse ---------- */

/** Codurile ?ref= din client -> vizite proprii; codurile de influencer / inexistente / inactive cad aici. */
export async function ownTouchesFromCodes(referralCodes, { db = defaultPrisma, now = Date.now() } = {}) {
  const codes = normalizeReferralCodes(referralCodes);
  if (!codes.length) return [];

  const vendors = await db.vendor.findMany({
    where: { referralCode: { in: codes.map((c) => c.code) } },
    select: { id: true, referralCode: true, isActive: true },
  });
  const vendorByCode = new Map(vendors.filter((v) => v.isActive !== false).map((v) => [v.referralCode, v]));

  return codes.flatMap(({ code, at, firstAt }) => {
    const vendor = vendorByCode.get(code);
    if (!vendor) return [];

    const last = clampPast(at, now) ?? now;
    const first = Math.min(last, clampPast(firstAt, now) ?? last);
    const base = { vendorId: String(vendor.id), storeKey: "", source: ATTRIBUTION_SOURCES.OWN_LINK };
    // prima și ultima vizită din navigarea curentă, în ordine
    return [...new Set([first, last])].map((time) => ({ ...base, at: time }));
  });
}

/**
 * PREGĂTIRE pentru domeniile proprii - nicio rută nu o expune. De apelat doar de server, după ce
 * magazinul a fost stabilit din host-ul verificat sau dintr-un cod de transfer de unică folosință.
 */
export async function ownDomainTouch(serviceId, { db = defaultPrisma, at = Date.now() } = {}) {
  const service = await db.vendorService.findUnique({
    where: { id: String(serviceId) },
    select: { id: true, vendorId: true, isActive: true },
  });
  if (!service || service.isActive === false) return null;
  return { vendorId: String(service.vendorId), storeKey: String(service.id), source: ATTRIBUTION_SOURCES.OWN_DOMAIN, at };
}

/* ---------- plasarea comenzii ---------- */

/**
 * Atribuirile proprii valabile ACUM pentru vânzătorii din comandă.
 * null = regulile noi sunt oprite (apelantul rămâne pe cele existente).
 *
 * @returns {Promise<null | ((ctx: {vendorId, serviceId?, influencerAt?}) =>
 *   null | {source: string, since: number, expiresAt: number})>}
 */
export async function loadOwnAttributions({
  req,
  userId = null,
  vendorIds,
  referralCodes,
  artfestAdAt,
  db = defaultPrisma,
  now = Date.now(),
  config = ownAttributionConfig(),
}) {
  if (!config.enabled) return null;

  const cookie = readAttributionCookie(req);
  const owners = ownersOf({ visitorId: cookie.visitorId, userId });
  const adTimes = [cookie.adAt, clampPast(artfestAdAt, now)].filter(Boolean);

  let rows = [];
  if (owners.length && db.customerVendorAttribution) {
    try {
      rows = await db.customerVendorAttribution.findMany({
        where: {
          ownerKey: { in: owners.map((o) => o.ownerKey) },
          vendorId: { in: [...new Set(vendorIds.map(String))] },
          expiresAt: { gt: new Date(now) },
        },
      });
    } catch (error) {
      if (!isMissingTable(error)) throw error;
    }
  }

  const fromRequest = (await ownTouchesFromCodes(referralCodes, { db, now })).filter(
    (touch) => !isInArtfestJourney(touch.at, adTimes, config.artfestJourneyMs)
  );

  const candidates = [
    ...rows.map((r) => ({
      vendorId: String(r.vendorId),
      storeKey: r.storeKey,
      source: r.source,
      since: toMs(r.firstTouchAt),
      expiresAt: toMs(r.expiresAt),
    })),
    ...fromRequest.map((t) => ({ ...t, since: t.at, expiresAt: t.at + config.windowMs })),
  ]
    .filter((c) => c.expiresAt > now)
    .sort((a, b) => a.since - b.since); // cea mai veche atribuire valabilă decide

  return ({ vendorId, serviceId = null, influencerAt = null }) => {
    const own = candidates.find(
      (c) => c.vendorId === String(vendorId) && (!c.storeKey || c.storeKey === String(serviceId))
    );
    if (!own) return null;

    // influencerul a fost primul, în același parcurs -> clientul e adus de el
    if (influencerAt && influencerAt <= own.since && own.since - influencerAt < config.artfestJourneyMs) return null;

    return { source: own.source, since: own.since, expiresAt: own.expiresAt };
  };
}

/** Cu regulile noi, vânzătorul coletului nu mai concurează ca promotor al propriei vânzări. */
export function withoutOwnVendor(attribution, shipmentVendorId) {
  return attribution && String(attribution.vendorId) === String(shipmentVendorId) ? null : attribution;
}

/** Comandă proprie: recomandarea altui vânzător nu se aplică; influencerul rămâne pe comandă. */
export function promoterForOwnOrder(promoter, ownOrder) {
  return ownOrder && promoter?.type === "VENDOR" ? { type: null } : promoter;
}

/** Câmpurile de comandă proprie peste cele ale promotorului (buildShipmentAttributionFields). */
export function applyOwnOrder(fields, ownOrder, ownOrdersBps) {
  if (!ownOrder) return fields;
  return { ...fields, vendorReferralCommissionOverrideBps: ownOrdersBps, vendorReferralOwnSaleAttributedAt: new Date() };
}
