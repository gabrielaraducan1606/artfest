// Conturile clienților magazinelor independente: izolare, planuri, autentificare, verificare / resetare, comenzi
// și documente, ștergere, downgrade și reactivare. Bază de date în memorie, emailuri simulate, fără rețea.
import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { cookieOptions, createStorefrontCustomerAccounts, customerAccountsEnabled } from "./storefrontCustomerAccounts.js";
import { aggregateCustomerOrders, createVendorStoreCustomers } from "./vendorStoreCustomers.js";

const ENV = { NODE_ENV: "test", JWT_SECRET: "test-secret", STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED: "true", APP_URL: "http://localhost:5173" };

function matches(row, where = {}) {
  return Object.entries(where).every(([k, v]) => {
    if (k === "OR") return v.some((w) => matches(row, w));
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("not" in v) return row[k] !== v.not;
      if ("gt" in v) return row[k] > v.gt;
      if ("contains" in v) return String(row[k] || "").toLowerCase().includes(String(v.contains).toLowerCase());
      if ("isNot" in v) return row[k] != null;
      return false;
    }
    return row[k] === v;
  });
}
function applyData(row, data) {
  for (const [k, v] of Object.entries(data)) row[k] = v && typeof v === "object" && "increment" in v ? (row[k] || 0) + v.increment : v;
  return row;
}

function fakeDb() {
  let seq = 0;
  const id = (p) => `${p}${String(++seq).padStart(10, "0")}`;
  const t = { customers: [], tokens: [], addresses: [], orders: [], refunds: [], services: [{ id: "svc_a", vendorId: "ven_a", title: "Atelier A", independentStore: {} }, { id: "svc_b", vendorId: "ven_b", title: "Atelier B", independentStore: {} }] };
  const db = {
    _: t,
    $transaction: (fn) => fn(db),
    vendorService: {
      findUnique: async ({ where }) => t.services.find((s) => s.id === where.id) || null,
      findMany: async ({ where }) => t.services.filter((s) => s.vendorId === where.vendorId),
    },
    storefrontCustomer: {
      findUnique: async ({ where }) =>
        where.serviceId_emailNormalized
          ? t.customers.find((c) => c.serviceId === where.serviceId_emailNormalized.serviceId && c.emailNormalized === where.serviceId_emailNormalized.emailNormalized) || null
          : t.customers.find((c) => c.id === where.id) || null,
      findFirst: async ({ where }) => t.customers.find((c) => matches(c, where)) || null,
      findMany: async ({ where }) => t.customers.filter((c) => matches(c, where)),
      count: async ({ where }) => t.customers.filter((c) => matches(c, where)).length,
      create: async ({ data }) => {
        if (t.customers.some((c) => c.serviceId === data.serviceId && c.emailNormalized === data.emailNormalized)) throw Object.assign(new Error("unique"), { code: "P2002" });
        const row = { id: id("cus"), tokenVersion: 0, status: "ACTIVE", emailVerifiedAt: null, createdAt: new Date(), ...data };
        t.customers.push(row);
        return row;
      },
      update: async ({ where, data }) => applyData(t.customers.find((c) => c.id === where.id), data),
    },
    storefrontCustomerToken: {
      create: async ({ data }) => (t.tokens.push({ id: id("tok"), usedAt: null, ...data }), t.tokens.at(-1)),
      updateMany: async ({ where, data }) => {
        const rows = t.tokens.filter((r) => matches(r, where));
        rows.forEach((r) => applyData(r, data));
        return { count: rows.length };
      },
      findUnique: async ({ where }) => {
        const r = t.tokens.find((x) => x.tokenHash === where.tokenHash);
        return r ? { ...r, customer: t.customers.find((c) => c.id === r.customerId) } : null;
      },
      deleteMany: async ({ where }) => ({ count: t.tokens.splice(0, t.tokens.length, ...t.tokens.filter((r) => !matches(r, where))).length }),
    },
    storefrontCustomerAddress: {
      findMany: async ({ where }) => t.addresses.filter((a) => matches(a, where)),
      count: async ({ where }) => t.addresses.filter((a) => matches(a, where)).length,
      findUnique: async ({ where }) => t.addresses.find((a) => a.id === where.id) || null,
      create: async ({ data }) => (t.addresses.push({ id: id("adr"), ...data }), t.addresses.at(-1)),
      updateMany: async ({ where, data }) => {
        const rows = t.addresses.filter((a) => matches(a, where));
        rows.forEach((r) => applyData(r, data));
        return { count: rows.length };
      },
      deleteMany: async ({ where }) => {
        const before = t.addresses.length;
        t.addresses = t.addresses.filter((a) => !matches(a, where));
        return { count: before - t.addresses.length };
      },
    },
    order: {
      findMany: async ({ where }) => t.orders.filter((o) => matches(o, where)),
      findFirst: async ({ where }) => t.orders.find((o) => matches(o, where)) || null,
    },
    orderRefund: { findMany: async ({ where }) => t.refunds.filter((r) => matches(r, where)) },
    invoice: { findMany: async () => [] },
  };
  return db;
}

const HOSTS = { "atelier-a.ro": "svc_a", "atelier-b.ro": "svc_b" };

function setup({ plans = { ven_a: "business", ven_b: "business" }, env = ENV, live = { "atelier-a.ro": true, "atelier-b.ro": true } } = {}) {
  const db = fakeDb();
  const mail = [];
  const accounts = createStorefrontCustomerAccounts({
    db,
    env,
    resolveSite: async (host) => {
      const sid = HOSTS[host];
      if (!sid || !live[host]) return { state: "unknown" };
      const svc = db._.services.find((s) => s.id === sid);
      return { state: "live", canonicalHost: host, store: { serviceId: sid }, service: { id: sid, vendorId: svc.vendorId } };
    },
    loadPlan: async (vendorId) => ({ planCode: plans[vendorId] || "basic", subscription: plans[vendorId] && plans[vendorId] !== "basic" ? { id: "s" } : null, inGrace: false, plan: { meta: {} } }),
    sendEmail: async (args) => (mail.push(args), { simulated: true }),
    hashPassword: async (p) => `h:${p}`,
    comparePassword: async (p, h) => h === `h:${p}`,
    logger: { warn() {} },
  });
  const lastToken = (kind) => mail.filter((m) => m.kind === kind).at(-1)?.link.split("#t=")[1];
  return { db, mail, accounts, lastToken, plans, live };
}

async function registered(ctx, host = "atelier-a.ro", email = "Ana@Example.ro") {
  await ctx.accounts.register(host, { email, name: "Ana Pop", password: "parola-buna", acceptTerms: true });
  await ctx.accounts.verifyEmail(host, ctx.lastToken("verify"));
  const { token } = await ctx.accounts.login(host, { email, password: "parola-buna" });
  return token;
}

const rejects = (p, status, code) => assert.rejects(p, (e) => e.status === status && (!code || e.code === code));

test("comutatorul: oprit implicit pe serverele publicate, explicit pornit / oprit", () => {
  assert.equal(customerAccountsEnabled({ NODE_ENV: "production" }), false);
  assert.equal(customerAccountsEnabled({ RENDER: "true" }), false);
  assert.equal(customerAccountsEnabled({ NODE_ENV: "development" }), true);
  assert.equal(customerAccountsEnabled({ NODE_ENV: "production", STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED: "true" }), true);
  assert.equal(customerAccountsEnabled({ NODE_ENV: "development", STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED: "false" }), false);
});

test("comutator oprit -> 404 la toate operațiile, fără interogări de cont", async () => {
  const ctx = setup({ env: { ...ENV, STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED: "false" } });
  await rejects(ctx.accounts.status("atelier-a.ro", null), 404);
  await rejects(ctx.accounts.register("atelier-a.ro", {}), 404);
  await rejects(ctx.accounts.requestDocumentsLink({ email: "a@b.ro" }), 404);
  assert.equal(await ctx.accounts.checkoutCustomerId("atelier-a.ro", "x"), null);
});

test("înregistrare + verificare email + autentificare (Business); email cu identitatea magazinului", async () => {
  const ctx = setup();
  const out = await ctx.accounts.register("atelier-a.ro", { email: "Ana@Example.ro", name: "Ana Pop", password: "parola-buna", acceptTerms: true });
  assert.equal(out.verificationSent, true);
  assert.equal(ctx.mail[0].storeName, "Atelier A");
  assert.match(ctx.mail[0].link, /^http:\/\/atelier-a\.ro\.localhost:5173\/cont\/verificare#t=[a-f0-9]{64}$/);
  assert.ok(!ctx.db._.tokens[0].tokenHash.includes(ctx.lastToken("verify")), "în DB doar hash-ul");
  await rejects(ctx.accounts.login("atelier-a.ro", { email: "ana@example.ro", password: "parola-buna" }), 403, "email_not_verified");
  await ctx.accounts.verifyEmail("atelier-a.ro", ctx.lastToken("verify"));
  const login = await ctx.accounts.login("atelier-a.ro", { email: "ANA@example.ro", password: "parola-buna" });
  assert.equal(login.customer.emailVerified, true);
  await rejects(ctx.accounts.login("atelier-a.ro", { email: "ana@example.ro", password: "gresit-123" }), 401, "invalid_credentials");
  // validări
  await rejects(ctx.accounts.register("atelier-a.ro", { email: "x@y.ro", name: "X Y", password: "scurt", acceptTerms: true }), 400, "weak_password");
  await rejects(ctx.accounts.register("atelier-a.ro", { email: "x@y.ro", name: "X Y", password: "parola-buna" }), 400, "terms_required");
});

test("izolare: același email = conturi distincte; sesiunea unui magazin nu e valabilă în altul și nici ca token marketplace", async () => {
  const ctx = setup();
  const tokenA = await registered(ctx, "atelier-a.ro");
  const tokenB = await registered(ctx, "atelier-b.ro");
  assert.equal(ctx.db._.customers.length, 2);
  assert.notEqual(ctx.db._.customers[0].id, ctx.db._.customers[1].id);
  assert.equal((await ctx.accounts.me("atelier-a.ro", tokenA)).customer.id, ctx.db._.customers[0].id);
  await rejects(ctx.accounts.me("atelier-b.ro", tokenA), 401);
  await rejects(ctx.accounts.me("atelier-a.ro", tokenB), 401);
  // un JWT marketplace (cheia JWT_SECRET) nu deschide contul; tokenul de client nu e valid cu cheia marketplace
  const marketplace = jwt.sign({ sub: ctx.db._.customers[0].id, sid: "svc_a", tv: 0 }, ENV.JWT_SECRET, { audience: "storefront-customer" });
  await rejects(ctx.accounts.me("atelier-a.ro", marketplace), 401);
  assert.throws(() => jwt.verify(tokenA, ENV.JWT_SECRET));
  // parola din magazinul A nu autentifică în B dacă diferă
  await rejects(ctx.accounts.login("atelier-b.ro", { email: "ana@example.ro", password: "alta-parola" }), 401);
});

test("înregistrarea nu dezvăluie dacă emailul există; resetarea parolei închide sesiunile vechi", async () => {
  const ctx = setup();
  const token = await registered(ctx);
  const again = await ctx.accounts.register("atelier-a.ro", { email: "ana@example.ro", name: "Altcineva", password: "parola-noua-1", acceptTerms: true });
  assert.deepEqual(again, { ok: true, verificationSent: true });
  assert.equal(ctx.db._.customers[0].name, "Ana Pop", "contul existent nu e suprascris");
  assert.deepEqual(await ctx.accounts.forgotPassword("atelier-a.ro", { email: "nimeni@example.ro" }), { ok: true });
  await ctx.accounts.forgotPassword("atelier-a.ro", { email: "ana@example.ro" });
  const reset = ctx.lastToken("reset");
  await ctx.accounts.resetPassword("atelier-a.ro", { token: reset, password: "parola-noua-1" });
  await rejects(ctx.accounts.resetPassword("atelier-a.ro", { token: reset, password: "parola-noua-2" }), 400, "invalid_token");
  await rejects(ctx.accounts.me("atelier-a.ro", token), 401);
  const { token: fresh } = await ctx.accounts.login("atelier-a.ro", { email: "ana@example.ro", password: "parola-noua-1" });
  // schimbarea parolei: verifică parola actuală, întoarce o sesiune nouă
  await rejects(ctx.accounts.changePassword("atelier-a.ro", fresh, { currentPassword: "gresit", newPassword: "parola-noua-3" }), 400, "wrong_password");
  const changed = await ctx.accounts.changePassword("atelier-a.ro", fresh, { currentPassword: "parola-noua-1", newPassword: "parola-noua-3" });
  await rejects(ctx.accounts.me("atelier-a.ro", fresh), 401);
  assert.ok((await ctx.accounts.me("atelier-a.ro", changed.token)).customer);
  // tokenul de resetare al magazinului A nu e acceptat pe domeniul B
  await ctx.accounts.forgotPassword("atelier-a.ro", { email: "ana@example.ro" });
  await rejects(ctx.accounts.resetPassword("atelier-b.ro", { token: ctx.lastToken("reset"), password: "parola-noua-4" }), 400, "invalid_token");
});

test("profil și adrese: doar ale clientului autentificat", async () => {
  const ctx = setup();
  const a = await registered(ctx, "atelier-a.ro", "ana@example.ro");
  const b = await registered(ctx, "atelier-a.ro", "ion@example.ro");
  const addr = { firstName: "Ana", lastName: "Pop", phone: "0700000000", county: "Cluj", city: "Cluj-Napoca", street: "Str. Lungă 1" };
  const { address } = await ctx.accounts.saveAddress("atelier-a.ro", a, addr);
  assert.equal(address.isDefault, true);
  await rejects(ctx.accounts.saveAddress("atelier-a.ro", a, { firstName: "Ana" }), 400, "address_incomplete");
  assert.equal((await ctx.accounts.listAddresses("atelier-a.ro", b)).addresses.length, 0);
  await rejects(ctx.accounts.saveAddress("atelier-a.ro", b, addr, address.id), 404);
  await rejects(ctx.accounts.deleteAddress("atelier-a.ro", b, address.id), 404);
  assert.equal((await ctx.accounts.updateProfile("atelier-a.ro", a, { name: "Ana Maria", phone: "0711 111 111" })).customer.name, "Ana Maria");
});

test("comenzi și facturi: doar comenzile legate de cont; comanda fără cont cu același email NU apare", async () => {
  const ctx = setup();
  const a = await registered(ctx, "atelier-a.ro", "ana@example.ro");
  const b = await registered(ctx, "atelier-a.ro", "ion@example.ro");
  const [ana, ion] = ctx.db._.customers;
  const ship = [{ serviceId: "svc_a", vendorId: "ven_a", status: "PENDING", items: [] }];
  ctx.db._.orders.push(
    { id: "ord_ana_0001", storefrontCustomerId: ana.id, status: "PAID", total: 100, createdAt: new Date("2026-12-01"), shipments: ship, shippingAddress: {} },
    { id: "ord_guest_001", storefrontCustomerId: null, customerEmail: "ana@example.ro", status: "PAID", total: 50, createdAt: new Date("2026-11-01"), shipments: ship, shippingAddress: {} },
    { id: "ord_ion_00001", storefrontCustomerId: ion.id, status: "PAID", total: 70, createdAt: new Date("2026-12-02"), shipments: ship, shippingAddress: {} }
  );
  const list = (await ctx.accounts.orders("atelier-a.ro", a)).orders;
  assert.deepEqual(list.map((o) => o.id), ["ord_ana_0001"]);
  assert.equal((await ctx.accounts.order("atelier-a.ro", a, "ord_ana_0001")).order.id, "ord_ana_0001");
  await rejects(ctx.accounts.order("atelier-a.ro", a, "ord_ion_00001"), 404);
  await rejects(ctx.accounts.order("atelier-a.ro", a, "ord_guest_001"), 404);
  await rejects(ctx.accounts.authorizeInvoice("atelier-a.ro", b, "ord_ana_0001"), 404);
  assert.equal(await ctx.accounts.authorizeInvoice("atelier-a.ro", a, "ord_ana_0001"), "ord_ana_0001");
  await rejects(ctx.accounts.orders("atelier-a.ro", null), 401);
});

test("checkout: comanda se leagă de cont doar pe Business activ și doar cu sesiunea acestui magazin", async () => {
  const ctx = setup();
  const a = await registered(ctx, "atelier-a.ro");
  assert.equal(await ctx.accounts.checkoutCustomerId("atelier-a.ro", a), ctx.db._.customers[0].id);
  assert.equal(await ctx.accounts.checkoutCustomerId("atelier-b.ro", a), null);
  assert.equal(await ctx.accounts.checkoutCustomerId("atelier-a.ro", null), null);
  ctx.plans.ven_a = "pro";
  assert.equal(await ctx.accounts.checkoutCustomerId("atelier-a.ro", a), null, "pe Pro comanda se plasează fără cont");
});

test("Business -> Pro: fără conturi noi; clienții existenți își văd comenzile; revenire pe Business = complet", async () => {
  const ctx = setup();
  const a = await registered(ctx);
  ctx.db._.orders.push({ id: "ord_ana_0001", storefrontCustomerId: ctx.db._.customers[0].id, status: "PAID", total: 10, createdAt: new Date(), shipments: [{ serviceId: "svc_a", vendorId: "ven_a", status: "PENDING", items: [] }], shippingAddress: {} });
  ctx.plans.ven_a = "pro";
  assert.equal((await ctx.accounts.status("atelier-a.ro", a)).registrationOpen, false);
  await rejects(ctx.accounts.register("atelier-a.ro", { email: "nou@example.ro", name: "Nou", password: "parola-buna", acceptTerms: true }), 403, "registration_closed");
  const relog = await ctx.accounts.login("atelier-a.ro", { email: "ana@example.ro", password: "parola-buna" });
  assert.equal(relog.mode, "readonly");
  assert.equal((await ctx.accounts.orders("atelier-a.ro", relog.token)).orders.length, 1);
  ctx.plans.ven_a = "business";
  assert.equal((await ctx.accounts.status("atelier-a.ro", a)).registrationOpen, true);
});

test("Business -> Basic (magazin nepublicat): domeniul nu mai răspunde, documentele prin link pe email (Artfest); reactivare", async () => {
  const ctx = setup();
  const a = await registered(ctx);
  ctx.db._.orders.push({ id: "ord_ana_0001", storefrontCustomerId: ctx.db._.customers[0].id, status: "PAID", total: 10, createdAt: new Date(), shipments: [{ serviceId: "svc_a", vendorId: "ven_a", status: "PENDING", items: [] }], shippingAddress: {} });
  ctx.plans.ven_a = "basic";
  ctx.live["atelier-a.ro"] = false;
  await rejects(ctx.accounts.me("atelier-a.ro", a), 404);
  assert.deepEqual(await ctx.accounts.requestDocumentsLink({ email: "ANA@example.ro" }), { ok: true });
  const docsMail = ctx.mail.find((m) => m.kind === "documents");
  assert.equal(docsMail.storeName, "Atelier A");
  assert.match(docsMail.link, /^http:\/\/localhost:5173\/documente-magazin#t=/);
  const t = ctx.lastToken("documents");
  const docs = await ctx.accounts.documentsByToken(t);
  assert.deepEqual(docs.orders.map((o) => o.id), ["ord_ana_0001"]);
  assert.equal(await ctx.accounts.authorizeDocumentInvoice(t, "ord_ana_0001"), "ord_ana_0001");
  await rejects(ctx.accounts.authorizeDocumentInvoice(t, "ord_other_001"), 404);
  await rejects(ctx.accounts.documentsByToken("0".repeat(64)), 400);
  // emailul necunoscut: același răspuns, niciun email
  const before = ctx.mail.length;
  await ctx.accounts.requestDocumentsLink({ email: "nimeni@example.ro" });
  assert.equal(ctx.mail.length, before);
  // reactivare Business + magazin republicat: aceeași sesiune funcționează din nou
  ctx.plans.ven_a = "business";
  ctx.live["atelier-a.ro"] = true;
  assert.ok((await ctx.accounts.me("atelier-a.ro", a)).customer);
});

test("protecția datelor: export, ștergere cu anonimizare, comenzile rămân", async () => {
  const ctx = setup();
  const a = await registered(ctx);
  const id = ctx.db._.customers[0].id;
  ctx.db._.orders.push({ id: "ord_ana_0001", storefrontCustomerId: id, status: "PAID", total: 10, createdAt: new Date(), shipments: [{ serviceId: "svc_a", vendorId: "ven_a", status: "PENDING", items: [] }], shippingAddress: {} });
  await ctx.accounts.saveAddress("atelier-a.ro", a, { firstName: "Ana", lastName: "Pop", phone: "0700", county: "Cluj", city: "Cluj", street: "Str 1" });
  const exp = await ctx.accounts.exportData("atelier-a.ro", a);
  assert.equal(exp.account.email, "Ana@Example.ro");
  assert.equal(exp.addresses.length, 1);
  assert.equal(exp.orders.length, 1);
  await rejects(ctx.accounts.deleteAccount("atelier-a.ro", a, { password: "gresit" }), 400);
  await ctx.accounts.deleteAccount("atelier-a.ro", a, { password: "parola-buna" });
  const c = ctx.db._.customers[0];
  assert.deepEqual([c.status, c.name, c.phone, c.passwordHash, c.email.endsWith("@deleted.local")], ["DELETED", "Cont șters", null, null, true]);
  assert.equal(ctx.db._.addresses.length, 0);
  assert.equal(ctx.db._.orders.length, 1, "comanda (și facturile ei) rămân");
  await rejects(ctx.accounts.me("atelier-a.ro", a), 401);
  // același email se poate înregistra din nou (cont nou, fără istoricul vechi)
  await ctx.accounts.register("atelier-a.ro", { email: "ana@example.ro", name: "Ana", password: "parola-buna", acceptTerms: true });
  assert.equal(ctx.db._.customers.length, 2);
});

test("„Clienții mei”: doar clienții vânzătorului, pe magazin; valoarea fără anulări și rambursări", async () => {
  const ctx = setup();
  await registered(ctx, "atelier-a.ro", "ana@example.ro");
  await registered(ctx, "atelier-b.ro", "ana@example.ro");
  const [ana] = ctx.db._.customers;
  ctx.db._.orders.push(
    { id: "o1", storefrontCustomerId: ana.id, status: "PAID", total: 100, createdAt: new Date("2026-12-01"), shipments: [{ id: "s1", vendorId: "ven_a", status: "DELIVERED" }] },
    { id: "o2", storefrontCustomerId: ana.id, status: "FULFILLED", total: 50, createdAt: new Date("2026-12-05"), shipments: [{ id: "s2", vendorId: "ven_a", status: "DELIVERED" }] },
    { id: "o3", storefrontCustomerId: ana.id, status: "CANCELLED", total: 80, createdAt: new Date("2026-12-07"), shipments: [{ id: "s3", vendorId: "ven_a", status: "CANCELLED" }] }
  );
  ctx.db._.refunds.push({ orderId: "o2", status: "SUCCEEDED", amountCents: 2000 }, { orderId: "o1", status: "BLOCKED", amountCents: 9999 });
  const svc = createVendorStoreCustomers({ db: ctx.db, env: ENV, loadPlan: async (v) => ({ planCode: ctx.plans[v], subscription: { id: "s" }, plan: { meta: {} } }) });
  const listA = await svc.list("ven_a");
  assert.equal(listA.total, 1, "clientul magazinului B (alt vânzător) nu apare");
  assert.deepEqual(
    [listA.customers[0].ordersCount, listA.customers[0].cancelledCount, listA.customers[0].valueCents, listA.customers[0].refundedCents],
    [2, 1, 13000, 2000]
  );
  assert.equal(new Date(listA.customers[0].lastOrderAt).toISOString().slice(0, 10), "2026-12-07");
  assert.equal((await svc.list("ven_a", { q: "ANA" })).total, 1);
  assert.equal((await svc.list("ven_a", { q: "nimeni" })).total, 0);
  await rejects(svc.list("ven_a", { serviceId: "svc_b" }), 404);
  const bCustomer = ctx.db._.customers[1];
  await rejects(svc.detail("ven_a", bCustomer.id), 404);
  const detail = await svc.detail("ven_a", ana.id);
  assert.deepEqual(detail.orders.map((o) => [o.id, o.refundedCents]), [["o1", 0], ["o2", 2000], ["o3", 0]]);
  // după downgrade datele rămân consultabile (business=false)
  ctx.plans.ven_a = "pro";
  assert.equal((await svc.list("ven_a")).business, false);
});

test("agregarea: rambursarea nu depășește totalul comenzii", () => {
  const m = aggregateCustomerOrders([{ id: "o", storefrontCustomerId: "c", status: "PAID", total: 10, createdAt: new Date() }], [{ orderId: "o", status: "SUCCEEDED", amountCents: 5000 }]);
  assert.equal(m.get("c").valueCents, 0);
});

test("cookie-ul sesiunii: httpOnly, host-only (fără domain), sigur pe serverele publicate", () => {
  const prod = cookieOptions({ NODE_ENV: "production" });
  assert.deepEqual([prod.httpOnly, prod.secure, prod.sameSite, "domain" in prod], [true, true, "lax", false]);
  assert.equal(cookieOptions({ NODE_ENV: "development" }).secure, false);
});

test("client Prisma fără modelele noi -> indisponibil (404), nu eroare de server", async () => {
  const ctx = setup();
  delete ctx.db.storefrontCustomer;
  await rejects(ctx.accounts.status("atelier-a.ro", null), 404);
});
