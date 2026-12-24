// backend/src/services/storefrontAccounts/storefrontCustomerAccounts.js
//
// Conturile clienților magazinelor independente (doar Business). Arhitectura aprobată 2026-12-22:
//  - contul aparține UNUI magazin (StorefrontCustomer, unic pe serviceId + email): același email = conturi distincte
//    în magazine diferite; nu e un cont Artfest Marketplace (tabelul User nu e atins);
//  - sesiunea: cookie propriu, doar pe domeniul magazinului (host-only), JWT semnat cu o cheie DERIVATĂ (nu cheia
//    marketplace-ului: authRequired nu-l poate accepta niciodată) și legat de magazin (sid) + versiunea tokenului;
//  - reutilizează: hash-ul parolelor (bcrypt, ca autentificarea actuală), tokenurile cu hash SHA-256 și expirare (ca
//    PasswordResetToken), emailurile cu identitatea magazinului (lib/mailer.js), pagina comenzii și facturile
//    (storefrontCheckout.storefrontOrderView, vendorClientInvoices), plasarea comenzii (placeStorefrontOrder).
//
// Drepturi (comutatorul STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED + planul efectiv al furnizorului):
//   full      Business activ: înregistrare, autentificare, comenzi noi legate de cont;
//   readonly  magazin publicat, dar planul nu mai e Business (ex. Pro): fără conturi noi; clienții existenți se
//             autentifică și își văd comenzile, facturile și documentele; comenzile noi se plasează fără cont;
//   off       comutator oprit: totul răspunde 404, ca înainte.
// Magazin nepublicat (ex. Basic, domeniu deconectat): documentele istorice prin link primit pe email, pe domeniul
// Artfest (requestDocumentsLink / documentsByToken). La revenirea pe Business conturile funcționează din nou.
//
// Comenzile istorice NU se asociază niciodată automat după email: doar comenzile plasate autentificat.
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { prisma as defaultPrisma } from "../../db.js";
import { getEffectivePlan, planRights } from "../effectivePlan.js";
import { publicStorefront } from "../storefront/storefrontSite.js";
import { ORDER_VIEW_SELECT, storefrontOrderView, storefrontReturnBase } from "../storefront/storefrontCheckout.js";
import { listClientInvoicesForOrder } from "../vendorClientInvoices.js";

export const CUSTOMER_COOKIE = "sf_customer";
const SESSION_DAYS = 30;
const VERIFY_HOURS = 24;
const RESET_MINUTES = 60;
const DOCUMENTS_MINUTES = 60;
const PASSWORD_MIN = Number(process.env.PASSWORD_MIN_LENGTH || 8);
const BCRYPT_ROUNDS = 12;
const AUDIENCE = "storefront-customer";
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

export class CustomerAccountError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const fail = (status, code, message) => new CustomerAccountError(status, code, message);
const notFound = () => fail(404, "not_found", "Pagina nu există.");

const isDeployed = (env) => String(env.NODE_ENV || "").toLowerCase() === "production" || Boolean(env.RENDER || env.RENDER_SERVICE_ID || env.VERCEL || env.VERCEL_ENV);

/** Comutatorul de lansare: „true” / „false” explicit; nesetat = pornit doar local, OPRIT pe serverele publicate. */
export function customerAccountsEnabled(env = process.env) {
  const v = String(env.STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED ?? "").trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  return !isDeployed(env);
}

/** Dreptul planului: conturi noi doar pe Business activ (inclusiv perioada de grație). */
export function customerAccountRights(effective) {
  const rights = planRights(effective);
  const business = rights.isPaidPlan && effective.planCode === "business";
  return { mode: business ? "full" : "readonly", planCode: effective.planCode };
}

export const normalizeEmail = (email) => String(email || "").trim().toLowerCase();
const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("hex");

function sessionKey(env) {
  const base = env.JWT_SECRET || "dev-secret-change-me";
  // cheie derivată: un token de client NU e valid ca token marketplace (și invers)
  return crypto.createHmac("sha256", base).update("storefront-customer-session:v1").digest("hex");
}

export function cookieOptions(env = process.env, maxAgeMs = SESSION_DAYS * 86400000) {
  const secure = isDeployed(env) || String(env.COOKIE_SECURE || "").toLowerCase() === "true";
  // fără `domain`: cookie host-only, doar pe domeniul magazinului curent
  return { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: maxAgeMs };
}

function publicCustomer(c) {
  return { id: c.id, email: c.email, name: c.name, phone: c.phone || "", emailVerified: Boolean(c.emailVerifiedAt), createdAt: c.createdAt };
}

function cleanName(value) {
  return String(value || "").replace(/[\r\n<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}
function cleanPhone(value) {
  const p = String(value || "").replace(/[^\d+ ]/g, "").trim().slice(0, 40);
  return p || null;
}
function checkPassword(password) {
  const p = String(password || "");
  if (p.length < PASSWORD_MIN || p.length > 200) throw fail(400, "weak_password", `Parola trebuie să aibă cel puțin ${PASSWORD_MIN} caractere.`);
  return p;
}

function cleanAddress(input = {}) {
  const v = (k, max) => String(input[k] ?? "").replace(/[\r\n]/g, " ").trim().slice(0, max);
  const a = {
    firstName: v("firstName", 80),
    lastName: v("lastName", 80),
    phone: v("phone", 40),
    county: v("county", 120),
    city: v("city", 160),
    street: v("street", 500),
    postalCode: v("postalCode", 16) || null,
    notes: v("notes", 500) || null,
  };
  const missing = ["firstName", "lastName", "phone", "county", "city", "street"].filter((k) => !a[k]);
  if (missing.length) throw fail(400, "address_incomplete", "Completează numele, telefonul, județul, localitatea și adresa.");
  return a;
}

export function createStorefrontCustomerAccounts({
  db = defaultPrisma,
  env = process.env,
  now = () => new Date(),
  resolveSite = (host) => publicStorefront({ host, db, env, now: now() }),
  loadPlan = (vendorId) => getEffectivePlan(vendorId, { db }),
  sendEmail = async (args) => (await import("../../lib/mailer.js")).sendStoreCustomerAccountEmail(args),
  hashPassword = (p) => bcrypt.hash(p, BCRYPT_ROUNDS),
  comparePassword = (p, h) => bcrypt.compare(p, h),
  logger = console,
} = {}) {
  // numele afișat al magazinului (aceeași ordine ca emailurile comenzilor: profil, titlu, vânzător)
  async function storeNameOf(serviceId) {
    const svc = await db.vendorService.findUnique({ where: { id: String(serviceId) }, select: { title: true, profile: { select: { displayName: true } }, vendor: { select: { displayName: true } } } }).catch(() => null);
    return cleanName(svc?.profile?.displayName || svc?.title || svc?.vendor?.displayName || "Magazin") || "Magazin";
  }

  /** Magazinul din domeniu + drepturile lui. Nimic dacă comutatorul e oprit sau magazinul nu e public. */
  async function storeFor(host) {
    if (!customerAccountsEnabled(env)) throw notFound();
    // client Prisma negenerat pentru modelele noi = funcționalitate indisponibilă (nu eroare de server)
    if (!db.storefrontCustomer || !db.storefrontCustomerToken) throw notFound();
    const site = await resolveSite(host);
    if (site?.state !== "live" || !site.service?.id) throw notFound();
    const effective = await loadPlan(site.service.vendorId);
    const { mode } = customerAccountRights(effective);
    const storeName = await storeNameOf(site.service.id);
    return { serviceId: String(site.service.id), vendorId: String(site.service.vendorId), canonicalHost: site.canonicalHost, storeName, mode };
  }

  const linkBase = (store) => {
    try {
      return storefrontReturnBase(store.canonicalHost, { env, testMode: !isDeployed(env) });
    } catch {
      return `https://${store.canonicalHost}`;
    }
  };

  async function issueToken(customer, purpose, minutes) {
    const token = newToken();
    // un singur token activ per scop: cele vechi nu mai pot fi folosite
    await db.storefrontCustomerToken.updateMany({ where: { customerId: customer.id, purpose, usedAt: null }, data: { usedAt: now() } });
    await db.storefrontCustomerToken.create({ data: { customerId: customer.id, purpose, tokenHash: hashToken(token), expiresAt: new Date(now().getTime() + minutes * 60000) } });
    return token;
  }

  async function consumeToken(token, purpose) {
    if (!/^[a-f0-9]{64}$/.test(String(token || ""))) return null;
    const row = await db.storefrontCustomerToken.findUnique({ where: { tokenHash: hashToken(token) }, include: { customer: true } });
    if (!row || row.purpose !== purpose || row.usedAt || row.expiresAt <= now() || row.customer?.status !== "ACTIVE") return null;
    const { count } = await db.storefrontCustomerToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: now() } });
    return count === 1 ? row.customer : null;
  }

  async function sendVerification(store, customer) {
    const token = await issueToken(customer, "VERIFY_EMAIL", VERIFY_HOURS * 60);
    await sendEmail({ to: customer.email, storeName: store.storeName, kind: "verify", customerName: customer.name, link: `${linkBase(store)}/cont/verificare#t=${token}`, logId: `sfc-verify-${hashToken(token).slice(0, 24)}` }).catch((e) =>
      logger.warn?.("[storefront accounts] verify email:", e?.message || e)
    );
  }

  function signSession(customer) {
    return jwt.sign({ sub: customer.id, sid: customer.serviceId, tv: customer.tokenVersion }, sessionKey(env), { audience: AUDIENCE, expiresIn: `${SESSION_DAYS}d` });
  }

  /** Clientul sesiunii, DOAR pentru magazinul din domeniu; altfel null (alt magazin, token vechi, cont șters). */
  async function sessionCustomer(store, token) {
    if (!token) return null;
    let payload;
    try {
      payload = jwt.verify(String(token), sessionKey(env), { audience: AUDIENCE });
    } catch {
      return null;
    }
    if (!payload?.sub || payload.sid !== store.serviceId) return null;
    const c = await db.storefrontCustomer.findUnique({ where: { id: String(payload.sub) } });
    if (!c || c.serviceId !== store.serviceId || c.status !== "ACTIVE" || c.tokenVersion !== payload.tv) return null;
    return c;
  }

  async function requireCustomer(host, token) {
    const store = await storeFor(host);
    const customer = await sessionCustomer(store, token);
    if (!customer) throw fail(401, "unauthenticated", "Autentifică-te pentru a continua.");
    return { store, customer };
  }

  /* ---------------- înregistrare, verificare, autentificare ---------------- */

  async function status(host, token) {
    const store = await storeFor(host);
    // migrația neaplicată -> P2021 -> 404 la rută: antetul nu arată contul
    await db.storefrontCustomer.findFirst({ where: { serviceId: store.serviceId }, select: { id: true } });
    const customer = await sessionCustomer(store, token);
    return { mode: store.mode, registrationOpen: store.mode === "full", customer: customer ? publicCustomer(customer) : null };
  }

  async function register(host, body = {}) {
    const store = await storeFor(host);
    if (store.mode !== "full") throw fail(403, "registration_closed", "Crearea de conturi noi nu este disponibilă momentan. Poți comanda fără cont.");
    const email = String(body.email || "").trim().slice(0, 254);
    const emailNormalized = normalizeEmail(email);
    if (!EMAIL_RE.test(emailNormalized)) throw fail(400, "invalid_email", "Adresa de email nu este validă.");
    const name = cleanName(body.name);
    if (name.length < 2) throw fail(400, "invalid_name", "Completează numele.");
    if (body.acceptTerms !== true) throw fail(400, "terms_required", "Pentru a crea contul trebuie să accepți termenii magazinului.");
    const password = checkPassword(body.password);
    const existing = await db.storefrontCustomer.findUnique({ where: { serviceId_emailNormalized: { serviceId: store.serviceId, emailNormalized } } });
    // același răspuns indiferent dacă emailul există deja (nu dezvăluim cine are cont)
    if (existing) {
      if (existing.status === "ACTIVE" && !existing.emailVerifiedAt) await sendVerification(store, existing);
      return { ok: true, verificationSent: true };
    }
    const customer = await db.storefrontCustomer.create({
      data: {
        serviceId: store.serviceId,
        vendorId: store.vendorId,
        email,
        emailNormalized,
        name,
        phone: cleanPhone(body.phone),
        passwordHash: await hashPassword(password),
        termsAcceptedAt: now(),
      },
    });
    await sendVerification(store, customer);
    return { ok: true, verificationSent: true };
  }

  async function verifyEmail(host, token) {
    const store = await storeFor(host);
    const customer = await consumeToken(token, "VERIFY_EMAIL");
    if (!customer || customer.serviceId !== store.serviceId) throw fail(400, "invalid_token", "Linkul nu mai este valabil. Autentifică-te pentru a primi unul nou.");
    await db.storefrontCustomer.update({ where: { id: customer.id }, data: { emailVerifiedAt: customer.emailVerifiedAt || now() } });
    return { ok: true };
  }

  async function login(host, body = {}) {
    const store = await storeFor(host);
    const emailNormalized = normalizeEmail(body.email);
    const c = emailNormalized ? await db.storefrontCustomer.findUnique({ where: { serviceId_emailNormalized: { serviceId: store.serviceId, emailNormalized } } }) : null;
    const ok = c && c.status === "ACTIVE" && c.passwordHash && (await comparePassword(String(body.password || ""), c.passwordHash));
    if (!ok) throw fail(401, "invalid_credentials", "Email sau parolă greșite.");
    if (!c.emailVerifiedAt) {
      await sendVerification(store, c);
      throw fail(403, "email_not_verified", "Confirmă adresa de email. Ți-am trimis din nou linkul de confirmare.");
    }
    await db.storefrontCustomer.update({ where: { id: c.id }, data: { lastLoginAt: now() } });
    return { token: signSession(c), customer: publicCustomer(c), mode: store.mode };
  }

  async function forgotPassword(host, body = {}) {
    const store = await storeFor(host);
    const emailNormalized = normalizeEmail(body.email);
    const c = emailNormalized ? await db.storefrontCustomer.findUnique({ where: { serviceId_emailNormalized: { serviceId: store.serviceId, emailNormalized } } }) : null;
    if (c && c.status === "ACTIVE") {
      const token = await issueToken(c, "RESET_PASSWORD", RESET_MINUTES);
      await sendEmail({ to: c.email, storeName: store.storeName, kind: "reset", customerName: c.name, link: `${linkBase(store)}/cont/resetare-parola#t=${token}`, logId: `sfc-reset-${hashToken(token).slice(0, 24)}` }).catch((e) =>
        logger.warn?.("[storefront accounts] reset email:", e?.message || e)
      );
    }
    return { ok: true }; // același răspuns: nu dezvăluim dacă emailul are cont
  }

  async function resetPassword(host, body = {}) {
    const store = await storeFor(host);
    const password = checkPassword(body.password);
    const customer = await consumeToken(body.token, "RESET_PASSWORD");
    if (!customer || customer.serviceId !== store.serviceId) throw fail(400, "invalid_token", "Linkul nu mai este valabil. Cere unul nou.");
    // parola nouă deconectează toate sesiunile vechi; resetarea prin email confirmă și adresa
    await db.storefrontCustomer.update({ where: { id: customer.id }, data: { passwordHash: await hashPassword(password), tokenVersion: { increment: 1 }, emailVerifiedAt: customer.emailVerifiedAt || now() } });
    return { ok: true };
  }

  async function changePassword(host, token, body = {}) {
    const { customer } = await requireCustomer(host, token);
    const ok = customer.passwordHash && (await comparePassword(String(body.currentPassword || ""), customer.passwordHash));
    if (!ok) throw fail(400, "wrong_password", "Parola actuală nu este corectă.");
    const password = checkPassword(body.newPassword);
    const updated = await db.storefrontCustomer.update({ where: { id: customer.id }, data: { passwordHash: await hashPassword(password), tokenVersion: { increment: 1 } } });
    return { ok: true, token: signSession(updated) };
  }

  /* ---------------- profil și adrese ---------------- */

  async function me(host, token) {
    const { store, customer } = await requireCustomer(host, token);
    return { mode: store.mode, customer: publicCustomer(customer) };
  }

  async function updateProfile(host, token, body = {}) {
    const { customer } = await requireCustomer(host, token);
    const data = {};
    if (body.name !== undefined) {
      const name = cleanName(body.name);
      if (name.length < 2) throw fail(400, "invalid_name", "Completează numele.");
      data.name = name;
    }
    if (body.phone !== undefined) data.phone = cleanPhone(body.phone);
    const updated = Object.keys(data).length ? await db.storefrontCustomer.update({ where: { id: customer.id }, data }) : customer;
    return { customer: publicCustomer(updated) };
  }

  async function listAddresses(host, token) {
    const { customer } = await requireCustomer(host, token);
    return { addresses: await db.storefrontCustomerAddress.findMany({ where: { customerId: customer.id }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] }) };
  }

  async function saveAddress(host, token, body = {}, addressId = null) {
    const { customer } = await requireCustomer(host, token);
    const data = cleanAddress(body);
    const count = await db.storefrontCustomerAddress.count({ where: { customerId: customer.id } });
    if (!addressId && count >= 10) throw fail(400, "too_many_addresses", "Poți salva cel mult 10 adrese.");
    const isDefault = body.isDefault === true || count === 0;
    return db.$transaction(async (tx) => {
      if (isDefault) await tx.storefrontCustomerAddress.updateMany({ where: { customerId: customer.id }, data: { isDefault: false } });
      if (addressId) {
        const { count: n } = await tx.storefrontCustomerAddress.updateMany({ where: { id: String(addressId), customerId: customer.id }, data: { ...data, ...(isDefault ? { isDefault: true } : {}) } });
        if (n !== 1) throw notFound();
        return { address: await tx.storefrontCustomerAddress.findUnique({ where: { id: String(addressId) } }) };
      }
      return { address: await tx.storefrontCustomerAddress.create({ data: { ...data, customerId: customer.id, isDefault } }) };
    });
  }

  async function deleteAddress(host, token, addressId) {
    const { customer } = await requireCustomer(host, token);
    const { count } = await db.storefrontCustomerAddress.deleteMany({ where: { id: String(addressId), customerId: customer.id } });
    if (!count) throw notFound();
    return { ok: true };
  }

  /* ---------------- comenzi și documente ---------------- */

  const ORDER_LIST_SELECT = { id: true, orderNumber: true, createdAt: true, status: true, paymentMethod: true, paidAt: true, total: true, currency: true, shipments: { select: { status: true } } };

  async function listOrders(customer) {
    const rows = await db.order.findMany({ where: { storefrontCustomerId: customer.id }, orderBy: { createdAt: "desc" }, take: 100, select: ORDER_LIST_SELECT });
    return rows.map((o) => ({ id: o.id, orderNumber: o.orderNumber, createdAt: o.createdAt, status: o.status, shipmentStatus: o.shipments?.[0]?.status || null, totalCents: Math.round(Number(o.total || 0) * 100), currency: o.currency || "RON" }));
  }

  /** O comandă a clientului: DOAR dacă e legată de contul lui (alt client / alt magazin -> 404). */
  async function ownOrder(customer, orderId) {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(orderId || ""))) throw notFound();
    const order = await db.order.findFirst({ where: { id: String(orderId), storefrontCustomerId: customer.id }, select: ORDER_VIEW_SELECT });
    if (!order || !order.shipments?.every((s) => String(s.serviceId) === customer.serviceId)) throw notFound();
    return order;
  }

  async function orders(host, token) {
    const { customer } = await requireCustomer(host, token);
    return { orders: await listOrders(customer) };
  }

  async function order(host, token, orderId) {
    const { customer } = await requireCustomer(host, token);
    const o = await ownOrder(customer, orderId);
    return { order: { id: o.id, ...(await storefrontOrderView(o, { db, env })) } };
  }

  /** Factura unei comenzi a clientului (id-ul comenzii, verificat); PDF-ul îl trimite ruta. */
  async function authorizeInvoice(host, token, orderId) {
    const { customer } = await requireCustomer(host, token);
    return (await ownOrder(customer, orderId)).id;
  }

  /** Comanda nouă plasată autentificat: id-ul contului doar pe Business activ; altfel fără cont (null). */
  async function checkoutCustomerId(host, token) {
    try {
      const store = await storeFor(host);
      if (store.mode !== "full") return null;
      const c = await sessionCustomer(store, token);
      return c?.id || null;
    } catch {
      return null;
    }
  }

  /* ---------------- protecția datelor: acces (export) și ștergere ---------------- */

  async function exportData(host, token) {
    const { store, customer } = await requireCustomer(host, token);
    const addresses = await db.storefrontCustomerAddress.findMany({ where: { customerId: customer.id } });
    return { store: store.storeName, exportedAt: now().toISOString(), account: publicCustomer(customer), addresses, orders: await listOrders(customer) };
  }

  /**
   * Ștergerea contului la cererea clientului: datele contului (parolă, nume, telefon, adrese, tokenuri) se șterg sau
   * se anonimizează; comenzile și facturile RĂMÂN (documente care trebuie păstrate), fără legătura cu un cont activ.
   */
  async function deleteAccount(host, token, body = {}) {
    const { customer } = await requireCustomer(host, token);
    const ok = customer.passwordHash && (await comparePassword(String(body.password || ""), customer.passwordHash));
    if (!ok) throw fail(400, "wrong_password", "Parola nu este corectă.");
    const at = now();
    const anon = `deleted-${customer.id}@deleted.local`;
    await db.$transaction(async (tx) => {
      await tx.storefrontCustomerAddress.deleteMany({ where: { customerId: customer.id } });
      await tx.storefrontCustomerToken.deleteMany({ where: { customerId: customer.id } });
      await tx.storefrontCustomer.update({
        where: { id: customer.id },
        data: { status: "DELETED", deletedAt: at, email: anon, emailNormalized: anon, name: "Cont șters", phone: null, passwordHash: null, tokenVersion: { increment: 1 } },
      });
    });
    return { ok: true };
  }

  /* ---------------- documente istorice fără domeniu (ex. Business -> Basic) ---------------- */

  /**
   * Pe domeniul Artfest: clientul își introduce emailul și primește, pentru FIECARE magazin în care are cont,
   * un link valabil 60 de minute. Același răspuns indiferent dacă emailul există.
   */
  async function requestDocumentsLink(body = {}) {
    if (!customerAccountsEnabled(env)) throw notFound();
    const emailNormalized = normalizeEmail(body.email);
    if (!EMAIL_RE.test(emailNormalized)) return { ok: true };
    const accounts = await db.storefrontCustomer.findMany({ where: { emailNormalized, status: "ACTIVE", emailVerifiedAt: { not: null } }, take: 20 });
    const appBase = String(env.APP_URL || env.FRONTEND_URL || "http://localhost:5173").replace(/\/$/, "");
    for (const c of accounts) {
      const token = await issueToken(c, "DOCUMENTS", DOCUMENTS_MINUTES);
      const storeName = await storeNameOf(c.serviceId);
      await sendEmail({ to: c.email, storeName, kind: "documents", customerName: c.name, link: `${appBase}/documente-magazin#t=${token}`, logId: `sfc-docs-${hashToken(token).slice(0, 24)}` }).catch((e) =>
        logger.warn?.("[storefront accounts] documents email:", e?.message || e)
      );
    }
    return { ok: true };
  }

  /** Linkul din email: tokenul rămâne valabil până expiră (se poate reveni la listă și descărca mai multe facturi). */
  async function documentsCustomer(token) {
    if (!customerAccountsEnabled(env) || !/^[a-f0-9]{64}$/.test(String(token || ""))) throw notFound();
    const row = await db.storefrontCustomerToken.findUnique({ where: { tokenHash: hashToken(token) }, include: { customer: true } });
    if (!row || row.purpose !== "DOCUMENTS" || row.usedAt || row.expiresAt <= now() || row.customer?.status !== "ACTIVE") throw fail(400, "invalid_token", "Linkul nu mai este valabil. Cere unul nou.");
    return row.customer;
  }

  async function documentsByToken(token) {
    const customer = await documentsCustomer(token);
    const list = await listOrders(customer);
    const withInvoices = [];
    for (const o of list) {
      const invoices = await Promise.resolve(listClientInvoicesForOrder({ db, orderId: o.id })).catch(() => []);
      withInvoices.push({ ...o, invoices: invoices.map((inv) => ({ id: inv.id, label: [inv.series, inv.number].filter(Boolean).join(" "), issueDate: inv.issueDate })) });
    }
    return { customer: { name: customer.name }, orders: withInvoices };
  }

  async function authorizeDocumentInvoice(token, orderId) {
    const customer = await documentsCustomer(token);
    return (await ownOrder(customer, orderId)).id;
  }

  return {
    status,
    register,
    verifyEmail,
    login,
    forgotPassword,
    resetPassword,
    changePassword,
    me,
    updateProfile,
    listAddresses,
    saveAddress,
    deleteAddress,
    orders,
    order,
    authorizeInvoice,
    checkoutCustomerId,
    exportData,
    deleteAccount,
    requestDocumentsLink,
    documentsByToken,
    authorizeDocumentInvoice,
    signSession,
    sessionCustomer,
  };
}
