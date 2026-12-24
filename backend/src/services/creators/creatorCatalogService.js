// backend/src/services/creators/creatorCatalogService.js
//
// Artfest Creators, etapa 1b: catalogul influencerilor pentru vânzătorii Artfest.
// Doar CITIRE: nu modifică profiluri, statusuri, oferte sau afilierea.
//
// Ce e vizibil (toate condițiile) - regula unică publicVisibility din creatorProfileService:
//   - o versiune aprobată (approvedSnapshot); un profil deja aprobat RĂMÂNE vizibil cât timp
//     modificările noi sunt în verificare (PENDING / CHANGES_REQUESTED), cu versiunea aprobată;
//   - nesuspendat, nepus pe pauză, disponibil pentru colaborări (availableForCollabs);
//   - contul de influencer ACTIV, neanonimizat + utilizatorul activ și neblocat (verificat aici).
// Conținutul afișat = approvedSnapshot (moderat), niciodată copia de lucru.
// Din copia de lucru se folosesc DOAR preferințele aplicate fără moderare încă din 1a
// (acceptsProducts / acceptsPaid / tariful orientativ / termenul obișnuit).
// Fără date private: email, telefon, nume legal, date de plată, id-ul contului.
//
// Ofertele: doar versiunea APROBATĂ (approvedVersion) a ofertelor active și nedezactivate
// de Admin (offerPublicState); o versiune nouă în verificare nu e afișată și nu o ascunde
// pe cea aprobată.
//
// Filtrarea și paginarea se fac pe server; clientul primește doar pagina cerută.
// Categoriile salvate ca grupe întregi („group:”) și excluderile („exclude:”) se
// rezolvă cu expandCreatorCategories, după catalogul CURENT.

import { prisma } from "../../db.js";
import {
  CREATOR_CATALOG_LIMITS,
  CREATOR_CATALOG_SORTS,
  CREATOR_COLLAB_TYPES,
  CREATOR_NICHES,
  CREATOR_PLATFORM_MARKUP,
  OFFER_CONTENT_TYPES,
  OFFER_TYPES,
  SOCIAL_PLATFORMS,
} from "../../config/creators.js";
import { CATEGORY_GROUP_LABELS } from "../../constants/categories.js";
import { GROUP_PREFIX, expandCreatorCategories, parseCategorySelection } from "../../lib/creatorCategorySelection.js";
import { creatorPriceView } from "../../lib/creatorPricing.js";
import { creatorCategoryLabels, creatorCategoryOptions } from "./creatorCatalogCategories.js";
import { CreatorError, PUBLIC_PROFILE_STATUSES, offerPublicState, publicVisibility } from "./creatorProfileService.js";

/* ===================== utilitare ===================== */

export function normalizeSearch(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const listParam = (value) =>
  [...new Set((Array.isArray(value) ? value : String(value ?? "").split(",")).map((v) => String(v).trim()).filter(Boolean))].slice(0, 20);

const toInt = (value, fallback) => {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * Validează parametrii de căutare (query string). Valorile necunoscute sunt ignorate
 * (nu fac 500 și nu lărgesc rezultatul pe nesimțite: o categorie invalidă => 400).
 */
export function parseCatalogQuery(query = {}, catalog = creatorCategoryOptions()) {
  const groups = new Set(catalog.map((c) => c.group));
  const keys = new Set(catalog.map((c) => c.value));

  const q = String(query.q ?? "").slice(0, CREATOR_CATALOG_LIMITS.queryMax);
  const niches = listParam(query.niche).filter((n) => Object.hasOwn(CREATOR_NICHES, n));
  const platforms = listParam(query.platform)
    .map((p) => p.toUpperCase())
    .filter((p) => Object.hasOwn(SOCIAL_PLATFORMS, p));
  const collab = Object.hasOwn(CREATOR_COLLAB_TYPES, String(query.collab || "")) ? String(query.collab) : null;

  const categories = listParam(query.category);
  for (const token of categories) {
    const ok = token.startsWith(GROUP_PREFIX) ? groups.has(token.slice(GROUP_PREFIX.length)) : keys.has(token);
    if (!ok) throw new CreatorError(400, "invalid_category", "Categoria aleasă nu există în catalog.");
  }

  let budgetMaxLei = null;
  if (query.budgetMax !== undefined && query.budgetMax !== "") {
    budgetMaxLei = toInt(query.budgetMax, NaN);
    if (!Number.isFinite(budgetMaxLei) || budgetMaxLei < 1 || budgetMaxLei > CREATOR_CATALOG_LIMITS.budgetMaxLei) {
      throw new CreatorError(400, "invalid_budget", `Bugetul trebuie să fie între 1 și ${CREATOR_CATALOG_LIMITS.budgetMaxLei} lei.`);
    }
  }

  const sort = Object.hasOwn(CREATOR_CATALOG_SORTS, String(query.sort || "")) ? String(query.sort) : "relevance";
  const pageSize = Math.min(Math.max(toInt(query.pageSize, CREATOR_CATALOG_LIMITS.pageSizeDefault), 1), CREATOR_CATALOG_LIMITS.pageSizeMax);
  const page = Math.max(toInt(query.page, 1), 1);
  return { q, niches, platforms, collab, categories, budgetMaxLei, sort, page, pageSize };
}

/* ===================== vizibilitate ===================== */

// pre-filtru în baza de date; regula completă (inclusiv approvedSnapshot) = isCatalogVisible
const VISIBLE_WHERE = Object.freeze({ status: { in: [...PUBLIC_PROFILE_STATUSES] }, approvedAt: { not: null }, suspendedAt: null, pausedAt: null, availableForCollabs: true });

const PROFILE_SELECT = {
  id: true,
  influencerId: true,
  status: true,
  slug: true,
  approvedSnapshot: true,
  approvedAt: true,
  suspendedAt: true,
  pausedAt: true,
  availableForCollabs: true,
  acceptsProducts: true,
  acceptsPaid: true,
  indicativeFeeCents: true,
  typicalTurnaroundDays: true,
};

/** Toate regulile de vizibilitate pentru vânzători, într-un singur loc. */
export function isCatalogVisible(profile, influencer, user) {
  if (!profile?.approvedSnapshot) return false;
  if (!publicVisibility(profile, influencer).visible) return false;
  if (!user || user.locked === true || (user.status && user.status !== "ACTIVE")) return false;
  return true;
}

async function loadOwners(db, profiles) {
  const influencerIds = [...new Set(profiles.map((p) => p.influencerId))];
  if (!influencerIds.length) return { influencers: new Map(), users: new Map() };
  const influencers = await db.influencerProfile.findMany({
    where: { id: { in: influencerIds } },
    select: { id: true, userId: true, status: true, anonymizedAt: true },
  });
  const userIds = [...new Set(influencers.map((i) => i.userId).filter(Boolean))];
  const users = userIds.length
    ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, status: true, locked: true } })
    : [];
  return { influencers: new Map(influencers.map((i) => [i.id, i])), users: new Map(users.map((u) => [u.id, u])) };
}

function visibleOnly(profiles, owners) {
  return profiles.filter((p) => {
    const influencer = owners.influencers.get(p.influencerId);
    return isCatalogVisible(p, influencer, influencer ? owners.users.get(influencer.userId) : null);
  });
}

/* ===================== serializare (doar date publice) ===================== */

const nicheList = (niches) => (niches || []).filter((n) => Object.hasOwn(CREATOR_NICHES, n)).map((value) => ({ value, label: CREATOR_NICHES[value] }));

/** Categoriile profilului, pentru afișare: grupă întreagă / parțială sau categorie individuală. */
export function categorySummary(list, catalog = creatorCategoryOptions()) {
  const labels = creatorCategoryLabels();
  const sel = parseCategorySelection(list, catalog);
  const out = [];
  for (const [group, excluded] of sel.groups) {
    out.push({ kind: "group", value: `${GROUP_PREFIX}${group}`, label: CATEGORY_GROUP_LABELS[group] || group, partial: excluded.size > 0 });
  }
  for (const key of sel.singles) out.push({ kind: "category", value: key, label: labels[key] || key, partial: false });
  return out;
}

function socialsPublic(socials) {
  return (Array.isArray(socials) ? socials : [])
    .filter((s) => Object.hasOwn(SOCIAL_PLATFORMS, s?.platform))
    .map((s) => ({
      platform: s.platform,
      label: SOCIAL_PLATFORMS[s.platform].label,
      url: s.url,
      handle: s.handle,
      followersDeclared: Number.isFinite(s.followersDeclared) ? s.followersDeclared : null,
      avgViewsDeclared: Number.isFinite(s.avgViewsDeclared) ? s.avgViewsDeclared : null,
    }));
}

const totalFollowers = (snapshot) => (snapshot?.socials || []).reduce((sum, s) => sum + (Number(s?.followersDeclared) || 0), 0);

function collabTypes(profile) {
  const out = [];
  if (profile.acceptsProducts) out.push({ value: "products", label: CREATOR_COLLAB_TYPES.products });
  if (profile.acceptsPaid) out.push({ value: "paid", label: CREATOR_COLLAB_TYPES.paid });
  return out;
}

// tariful orientativ are sens doar pentru colaborări plătite
const feeOf = (profile) => (profile.acceptsPaid && Number.isInteger(profile.indicativeFeeCents) && profile.indicativeFeeCents > 0 ? profile.indicativeFeeCents : null);

export function serializeCatalogCard(profile, catalog = creatorCategoryOptions()) {
  const snap = profile.approvedSnapshot || {};
  return {
    slug: snap.slug || profile.slug,
    displayName: snap.displayName || "",
    avatarUrl: snap.avatarUrl || null,
    city: snap.city || null,
    niches: nicheList(snap.niches),
    categories: categorySummary(snap.preferredCategories, catalog),
    socials: socialsPublic(snap.socials).map(({ platform, label, handle, followersDeclared }) => ({ platform, label, handle, followersDeclared })),
    followersDeclaredTotal: totalFollowers(snap),
    collabTypes: collabTypes(profile),
    price: creatorPriceView(feeOf(profile), CREATOR_PLATFORM_MARKUP),
    portfolioCount: Array.isArray(snap.portfolio) ? snap.portfolio.length : 0,
  };
}

export function serializeCatalogProfile(profile, catalog = creatorCategoryOptions()) {
  const snap = profile.approvedSnapshot || {};
  return {
    ...serializeCatalogCard(profile, catalog),
    socials: socialsPublic(snap.socials),
    bio: snap.bio || null,
    contentLanguages: Array.isArray(snap.contentLanguages) ? snap.contentLanguages : [],
    portfolio: (Array.isArray(snap.portfolio) ? snap.portfolio : []).map((p) => ({
      kind: p.kind,
      imageUrl: p.imageUrl || null,
      linkUrl: p.linkUrl || null,
      title: p.title || "",
      description: p.description || null,
    })),
    typicalTurnaroundDays: Number.isInteger(profile.typicalTurnaroundDays) ? profile.typicalTurnaroundDays : null,
    approvedAt: profile.approvedAt || null,
  };
}

/* ===================== oferte publice (doar versiunea aprobată) ===================== */

function serializePublicOffer(offer, version) {
  const deliverables = Array.isArray(version.deliverables) ? version.deliverables : [];
  return {
    id: offer.id,
    title: version.title || "",
    description: version.description || null,
    platform: version.platform || null,
    platformLabel: SOCIAL_PLATFORMS[version.platform]?.label || null,
    type: version.type || null,
    typeLabel: OFFER_TYPES[version.type] || null,
    deliverables: deliverables
      .filter((d) => d && Number.isInteger(Number(d.count)))
      .map((d) => ({ type: d.type, label: OFFER_CONTENT_TYPES[d.type] || d.type, count: Number(d.count) })),
    turnaroundDays: Number.isInteger(version.turnaroundDays) ? version.turnaroundDays : null,
    acceptsProduct: Boolean(version.acceptsProduct),
    conditions: version.conditions || null,
    price: creatorPriceView(version.creatorFeeCents ?? null, CREATOR_PLATFORM_MARKUP),
  };
}

/** Ofertele afișabile ale profilurilor date: Map profileId -> [ofertă publică]. */
export async function loadPublicOffers(db, profileIds) {
  const out = new Map(profileIds.map((id) => [id, []]));
  if (!profileIds.length) return out;
  const offers = (
    await db.creatorOffer.findMany({
      where: { profileId: { in: profileIds }, isActive: true, disabledByAdminAt: null, approvedVersion: { not: null } },
      orderBy: { createdAt: "asc" },
    })
  ).filter((o) => offerPublicState(o).visible);
  if (!offers.length) return out;
  const versions = await db.creatorOfferVersion.findMany({ where: { offerId: { in: offers.map((o) => o.id) } } });
  for (const offer of offers) {
    // EXCLUSIV versiunea aprobată, chiar dacă există una mai nouă în verificare
    const version = versions.find((v) => v.offerId === offer.id && v.version === offer.approvedVersion);
    if (version) out.get(offer.profileId)?.push(serializePublicOffer(offer, version));
  }
  return out;
}

/* ===================== filtre + sortare ===================== */

/** Filtrele aplicate unui profil vizibil. Întoarce null dacă nu se potrivește, altfel scorul de relevanță. */
export function matchCatalogProfile(profile, filters, catalog = creatorCategoryOptions(), wantedCategories = null) {
  const snap = profile.approvedSnapshot || {};
  if (filters.q) {
    const needle = normalizeSearch(filters.q);
    const hay = [snap.displayName, ...(snap.socials || []).map((s) => s?.handle)].map(normalizeSearch).join(" ");
    if (needle && !hay.includes(needle)) return null;
  }
  const niches = new Set(snap.niches || []);
  const nicheHits = filters.niches.filter((n) => niches.has(n)).length;
  if (filters.niches.length && !nicheHits) return null;

  if (filters.platforms.length) {
    const own = new Set((snap.socials || []).map((s) => s?.platform));
    if (!filters.platforms.some((p) => own.has(p))) return null;
  }

  if (filters.collab === "products" && !profile.acceptsProducts) return null;
  if (filters.collab === "paid" && !profile.acceptsPaid) return null;

  if (filters.budgetMaxLei != null) {
    const fee = feeOf(profile);
    // fără tarif declarat nu putem spune că încape în buget
    if (fee == null || fee > filters.budgetMaxLei * 100) return null;
  }

  let categoryHits = 0;
  if (wantedCategories && wantedCategories.size) {
    const own = expandCreatorCategories(snap.preferredCategories, catalog);
    for (const key of wantedCategories) if (own.has(key)) categoryHits += 1;
    if (!categoryHits) return null;
  }

  const completeness = (snap.avatarUrl ? 1 : 0) + ((snap.portfolio || []).length ? 1 : 0) + (snap.bio ? 0.5 : 0);
  // categoriile se potrivesc pe subcategorii: o grupă întreagă nu trebuie să cântărească de zeci de ori mai mult
  return Math.min(categoryHits, 5) * 3 + nicheHits * 2 + completeness;
}

const time = (d) => (d ? new Date(d).getTime() : 0);

function sorter(sort) {
  const byRecent = (a, b) => time(b.profile.approvedAt) - time(a.profile.approvedAt) || String(a.profile.slug).localeCompare(String(b.profile.slug));
  if (sort === "recent") return byRecent;
  if (sort === "followers") return (a, b) => totalFollowers(b.profile.approvedSnapshot) - totalFollowers(a.profile.approvedSnapshot) || byRecent(a, b);
  if (sort === "fee_asc") {
    return (a, b) => {
      const fa = feeOf(a.profile);
      const fb = feeOf(b.profile);
      if (fa == null && fb == null) return byRecent(a, b);
      if (fa == null) return 1;
      if (fb == null) return -1;
      return fa - fb || byRecent(a, b);
    };
  }
  return (a, b) => b.score - a.score || byRecent(a, b);
}

/* ===================== API ===================== */

export async function listCatalog({ query = {}, db = prisma } = {}) {
  const catalog = creatorCategoryOptions();
  const filters = parseCatalogQuery(query, catalog);
  const wantedCategories = filters.categories.length ? expandCreatorCategories(filters.categories, catalog) : null;

  // pre-filtrare indexată în baza de date ([status, suspendedAt, pausedAt]); doar câmpurile necesare
  const where = { ...VISIBLE_WHERE };
  if (filters.collab === "products") where.acceptsProducts = true;
  if (filters.collab === "paid" || filters.budgetMaxLei != null) where.acceptsPaid = true;
  if (filters.budgetMaxLei != null) where.indicativeFeeCents = { not: null, lte: filters.budgetMaxLei * 100 };

  const candidates = await db.creatorProfile.findMany({
    where,
    select: PROFILE_SELECT,
    orderBy: { approvedAt: "desc" },
    take: CREATOR_CATALOG_LIMITS.scanMax,
  });
  const owners = await loadOwners(db, candidates);
  const matched = [];
  for (const profile of visibleOnly(candidates, owners)) {
    const score = matchCatalogProfile(profile, filters, catalog, wantedCategories);
    if (score != null) matched.push({ profile, score });
  }
  matched.sort(sorter(filters.sort));

  const total = matched.length;
  const pages = Math.max(Math.ceil(total / filters.pageSize), 1);
  const start = (filters.page - 1) * filters.pageSize;
  const pageRows = matched.slice(start, start + filters.pageSize);
  const offers = await loadPublicOffers(db, pageRows.map(({ profile }) => profile.id));
  return {
    items: pageRows.map(({ profile }) => ({ ...serializeCatalogCard(profile, catalog), offersCount: offers.get(profile.id)?.length || 0 })),
    total,
    page: filters.page,
    pageSize: filters.pageSize,
    pages,
    sort: filters.sort,
  };
}

export async function getCatalogProfile({ slug, db = prisma } = {}) {
  const value = String(slug || "").trim().toLowerCase();
  const notFound = () => new CreatorError(404, "creator_not_found", "Profilul nu există sau nu mai este disponibil.");
  if (!value || value.length > 80) throw notFound();
  const profile = await db.creatorProfile.findUnique({ where: { slug: value }, select: PROFILE_SELECT });
  if (!profile) throw notFound();
  const owners = await loadOwners(db, [profile]);
  // un profil nevizibil răspunde identic cu unul inexistent (fără a dezvălui statusul)
  if (!visibleOnly([profile], owners).length) throw notFound();
  const offers = await loadPublicOffers(db, [profile.id]);
  return { ...serializeCatalogProfile(profile), offers: offers.get(profile.id) || [] };
}

/** Opțiunile filtrelor pentru interfața vânzătorului. */
export function catalogOptions() {
  const toList = (obj) => Object.entries(obj).map(([value, label]) => ({ value, label }));
  return {
    niches: toList(CREATOR_NICHES),
    platforms: Object.entries(SOCIAL_PLATFORMS).map(([value, def]) => ({ value, label: def.label })),
    collabTypes: toList(CREATOR_COLLAB_TYPES),
    sorts: toList(CREATOR_CATALOG_SORTS),
    categories: creatorCategoryOptions(),
    groups: Object.entries(CATEGORY_GROUP_LABELS)
      .filter(([g]) => creatorCategoryOptions().some((c) => c.group === g))
      .map(([value, label]) => ({ value: `${GROUP_PREFIX}${value}`, group: value, label })),
    limits: { pageSizeMax: CREATOR_CATALOG_LIMITS.pageSizeMax, budgetMaxLei: CREATOR_CATALOG_LIMITS.budgetMaxLei },
  };
}

/**
 * Etapa 2a: profilul către care un vânzător poate trimite o cerere de colaborare - exact
 * aceleași reguli ca în catalog (aprobat, nesuspendat, fără pauză, disponibil, cont activ).
 * @returns {Promise<null | { profile, influencer, user, card }>} null = invizibil / inexistent
 */
export async function loadVisibleCreatorProfile({ db = prisma, slug = null, id = null } = {}) {
  const where = id ? { id: String(id) } : { slug: String(slug || "").trim().toLowerCase() };
  if (!where.id && (!where.slug || where.slug.length > 80)) return null;
  const profile = await db.creatorProfile.findUnique({ where, select: PROFILE_SELECT });
  if (!profile) return null;
  const owners = await loadOwners(db, [profile]);
  const influencer = owners.influencers.get(profile.influencerId) || null;
  const user = influencer ? owners.users.get(influencer.userId) || null : null;
  if (!isCatalogVisible(profile, influencer, user)) return null;
  return { profile, influencer, user, card: serializeCatalogCard(profile) };
}
