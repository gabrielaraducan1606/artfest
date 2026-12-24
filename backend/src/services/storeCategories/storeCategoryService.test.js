// Categorii individuale per magazin: drepturi pe plan (Pro / Business), 2 niveluri, apartenență la magazin,
// revenire la Basic (totul păstrat, neadministrabil, invizibil public), corectură Admin, filtru public.
// DB în memorie; fără rețea.
//
// Rulare: npm run test:backend:file -- src/services/storeCategories/storeCategoryService.test.js

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5/x";
const S = await import("./storeCategoryService.js");
S.setStoreCategoriesSupportedForTests(true);

const PRO = { canManageStoreCategories: true, canCustomizeStoreMenu: true };
const BASIC = { canManageStoreCategories: false, canCustomizeStoreMenu: false };

let seq = 0;
let t; // tabele
function matches(row, where = {}) {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("startsWith" in v) return String(row[k]).startsWith(v.startsWith);
    }
    return (row[k] ?? null) === (v ?? null);
  });
}
const db = {
  vendorService: { findFirst: async ({ where }) => t.services.find((s) => matches(s, where)) || null },
  product: {
    findUnique: async ({ where }) => {
      const p = t.products.find((x) => x.id === where.id);
      return p ? { ...p, service: { vendorId: t.services.find((s) => s.id === p.serviceId).vendorId } } : null;
    },
  },
  storeCategory: {
    findMany: async ({ where }) =>
      t.cats.filter((c) => matches(c, where)).map((c) => ({ ...c, _count: { products: t.links.filter((l) => l.categoryId === c.id).length } })),
    findFirst: async ({ where, orderBy }) => {
      const rows = t.cats.filter((c) => matches(c, where));
      if (orderBy?.sortOrder === "desc") rows.sort((a, b) => b.sortOrder - a.sortOrder);
      return rows[0] || null;
    },
    count: async ({ where }) => t.cats.filter((c) => matches(c, where)).length,
    create: async ({ data }) => {
      const row = { id: `c${++seq}`, ...data };
      t.cats.push(row);
      return row;
    },
    update: async ({ where, data }) => Object.assign(t.cats.find((c) => c.id === where.id), data),
    delete: async ({ where }) => {
      t.cats = t.cats.filter((c) => c.id !== where.id);
    },
  },
  productStoreCategory: {
    findMany: async ({ where }) => t.links.filter((l) => matches(l, where)),
    deleteMany: async ({ where }) => {
      t.links = t.links.filter((l) => !matches(l, where));
    },
    createMany: async ({ data }) => {
      t.links.push(...data);
    },
  },
  $transaction: async (ops) => Promise.all(ops),
};

beforeEach(() => {
  seq = 0;
  t = {
    services: [
      { id: "s1", vendorId: "v1" },
      { id: "s2", vendorId: "v1" }, // al doilea magazin al aceluiași furnizor (Business)
      { id: "sx", vendorId: "v2" },
    ],
    products: [
      { id: "p1", serviceId: "s1" },
      { id: "p2", serviceId: "s2" },
    ],
    cats: [],
    links: [],
  };
});

const make = (body, { serviceId = "s1", rights = PRO } = {}) => S.createStoreCategory({ db, vendorId: "v1", serviceId, body, rights });
const rejects = (promise, code) => assert.rejects(promise, (e) => e.code === code);

test("drepturi: Pro / Business administrează; Basic doar vede configurația salvată", async () => {
  assert.deepEqual(S.storeCustomizationRights({ isPaidPlan: true, planCode: "pro" }).canManageStoreCategories, true);
  assert.deepEqual(S.storeCustomizationRights({ isPaidPlan: false, planCode: "basic" }).canCustomizeStoreMenu, false);

  await rejects(make({ name: "Cani" }, { rights: BASIC }), "plan_required");
  const cani = await make({ name: "Căni pictate" });
  assert.equal(cani.slug, "cani-pictate");

  const basicView = await S.listStoreCategories({ db, vendorId: "v1", serviceId: "s1", rights: BASIC });
  assert.equal(basicView.canManage, false);
  assert.equal(basicView.items.length, 1, "configurația rămâne salvată și vizibilă vânzătorului");
  for (const run of [
    S.updateStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: cani.id, body: { name: "X" }, rights: BASIC }),
    S.deleteStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: cani.id, rights: BASIC }),
    S.setProductStoreCategories({ db, productId: "p1", categoryIds: [cani.id], actor: { vendorId: "v1" }, rights: BASIC }),
  ]) await rejects(run, "plan_required");
  assert.equal(t.cats[0].name, "Căni pictate", "nimic modificat");
});

test("două niveluri: subcategorie doar sub o categorie principală; o categorie cu subcategorii nu devine subcategorie", async () => {
  const cadouri = await make({ name: "Cadouri" });
  const mama = await make({ name: "Pentru mama", parentId: cadouri.id });
  await rejects(make({ name: "Prea adânc", parentId: mama.id }), "max_depth");
  const decor = await make({ name: "Decor" });
  await rejects(S.updateStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: cadouri.id, body: { parentId: decor.id }, rights: PRO }), "has_children");
  await rejects(S.updateStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: decor.id, body: { parentId: decor.id }, rights: PRO }), "invalid_parent");

  const { items } = await S.listStoreCategories({ db, vendorId: "v1", serviceId: "s1", rights: PRO });
  assert.deepEqual(items.map((c) => [c.name, c.children.map((x) => x.name)]), [["Cadouri", ["Pentru mama"]], ["Decor", []]]);

  // ștergere: cu subcategorii => 409; subcategoria se șterge, produsele rămân
  await S.setProductStoreCategories({ db, productId: "p1", categoryIds: [mama.id], actor: { vendorId: "v1" }, rights: PRO });
  await rejects(S.deleteStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: cadouri.id, rights: PRO }), "has_children");
  await S.deleteStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: mama.id, rights: PRO });
  assert.equal(t.links.length, 0);
  assert.equal(t.products.length, 2, "produsele nu sunt atinse");
});

test("fiecare magazin are categoriile lui: alt magazin / alt furnizor => refuzat", async () => {
  const s1 = await make({ name: "Cani" });
  const s2 = await make({ name: "Cani" }, { serviceId: "s2" });
  assert.equal(s2.slug, "cani", "același nume în magazine diferite");
  await rejects(make({ name: "Parent străin", parentId: s1.id }, { serviceId: "s2" }), "invalid_parent");
  await rejects(S.createStoreCategory({ db, vendorId: "v1", serviceId: "sx", body: { name: "X" }, rights: PRO }), "store_not_found");
  await rejects(S.listStoreCategories({ db, vendorId: "v2", serviceId: "s1", rights: PRO }), "store_not_found");

  // produs din s1 cu o categorie din s2 => refuzat
  await rejects(S.setProductStoreCategories({ db, productId: "p1", categoryIds: [s2.id], actor: { vendorId: "v1" }, rights: PRO }), "invalid_categories");
  // produsul altui furnizor => 404
  await rejects(S.setProductStoreCategories({ db, productId: "p1", categoryIds: [s1.id], actor: { vendorId: "v2" }, rights: PRO }), "product_not_found");
});

test("produs în mai multe categorii; limita pe produs; înlocuire fără scrieri inutile", async () => {
  const ids = [];
  for (let i = 0; i < 11; i++) ids.push((await make({ name: `Cat ${i}` })).id);
  await rejects(S.setProductStoreCategories({ db, productId: "p1", categoryIds: ids, actor: { vendorId: "v1" }, rights: PRO }), "too_many_categories");

  const first = await S.setProductStoreCategories({ db, productId: "p1", categoryIds: ids.slice(0, 3), actor: { vendorId: "v1" }, rights: PRO });
  assert.equal(first.changed, true);
  const same = await S.setProductStoreCategories({ db, productId: "p1", categoryIds: ids.slice(0, 3), actor: { vendorId: "v1" }, rights: PRO });
  assert.equal(same.changed, false);
  await S.setProductStoreCategories({ db, productId: "p1", categoryIds: [ids[1]], actor: { vendorId: "v1" }, rights: PRO });
  assert.deepEqual(t.links.map((l) => l.categoryId), [ids[1]]);
});

test("Admin corectează categoriile produsului și pe un magazin Basic (fără drept de plan)", async () => {
  const cani = await make({ name: "Cani" });
  const r = await S.setProductStoreCategories({ db, productId: "p1", categoryIds: [cani.id], actor: { admin: true } });
  assert.deepEqual(r.storeCategoryIds, [cani.id]);
  const view = await S.getProductStoreCategories({ db, productId: "p1", actor: { admin: true } });
  assert.deepEqual(view.storeCategoryIds, [cani.id]);
  assert.equal(view.categories[0].name, "Cani");
});

test("public: Pro => categoriile vizibile și filtrul; Basic => aspectul standard (nimic afișat, filtrul ignorat)", async () => {
  const cadouri = await make({ name: "Cadouri" });
  const mama = await make({ name: "Pentru mama", parentId: cadouri.id });
  const ascunsa = await make({ name: "Ascunsă", isVisible: false });
  await make({ name: "Sub ascunsă", parentId: ascunsa.id });

  const tree = await S.listPublicStoreCategories({ db, serviceId: "s1", rights: PRO });
  assert.deepEqual(tree.map((c) => [c.slug, c.children.map((x) => x.slug)]), [["cadouri", ["pentru-mama"]]]);

  assert.deepEqual(await S.publicStoreCategoryProductWhere({ db, serviceId: "s1", slug: "cadouri", rights: PRO }), {
    storeCategories: { some: { categoryId: { in: [cadouri.id, mama.id] } } },
  });
  assert.deepEqual(await S.publicStoreCategoryProductWhere({ db, serviceId: "s1", slug: "pentru-mama", rights: PRO }), {
    storeCategories: { some: { categoryId: { in: [mama.id] } } },
  });
  assert.deepEqual(await S.publicStoreCategoryProductWhere({ db, serviceId: "s1", slug: "ascunsa", rights: PRO }), { id: { in: [] } });

  // revenire la Basic: configurația rămâne în baza de date, dar magazinul arată standard
  assert.deepEqual(await S.listPublicStoreCategories({ db, serviceId: "s1", rights: BASIC }), []);
  assert.equal(await S.publicStoreCategoryProductWhere({ db, serviceId: "s1", slug: "cadouri", rights: BASIC }), null);
  assert.equal(t.cats.length, 4);
});

test("înainte de migrație: 503 clar pentru administrare, public fără efect", async () => {
  S.setStoreCategoriesSupportedForTests(false);
  try {
    await rejects(make({ name: "Cani" }), "store_categories_unavailable");
    assert.deepEqual(await S.listPublicStoreCategories({ db, serviceId: "s1", rights: PRO }), []);
    assert.equal(await S.publicStoreCategoryProductWhere({ db, serviceId: "s1", slug: "x", rights: PRO }), null);
  } finally {
    S.setStoreCategoriesSupportedForTests(true);
  }
});

test("denumire: text simplu, fără HTML, lungime limitată; slug fără diacritice, unic în magazin", async () => {
  assert.equal(S.cleanCategoryName("  Căni   <b>pictate</b> "), "Căni bpictate/b");
  await rejects(make({ name: "   " }), "name_required");
  await rejects(make({ name: "x".repeat(61) }), "name_too_long");
  assert.equal(S.slugifyCategoryName("Țesături & Șnururi"), "tesaturi-snururi");
  await make({ name: "Decor" });
  assert.equal((await make({ name: "decor" })).slug, "decor-2");
});

test("redenumirea păstrează adresa (slug-ul): linkurile ?categorie= distribuite rămân valabile", async () => {
  const c = await make({ name: "Căni pictate" });
  const renamed = await S.updateStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: c.id, body: { name: "Căni pictate manual" }, rights: PRO });
  assert.equal(renamed.name, "Căni pictate manual");
  assert.equal(renamed.slug, "cani-pictate");
  // același nume trimis din nou: nicio scriere
  const again = await S.updateStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: c.id, body: { name: "Căni pictate manual" }, rights: PRO });
  assert.equal(again.slug, "cani-pictate");
});

test("descriere + imagine reprezentativă: text simplu limitat; imaginea doar din uploadul propriu (R2)", async () => {
  const publicUrl = (key) => `https://cdn.test/${key}`;
  const own = "https://cdn.test/products/u1/a.jpg";
  const make2 = (body, uploaderId = "u1") =>
    S.createStoreCategory({ db, vendorId: "v1", serviceId: "s1", body, rights: PRO, uploaderId, publicUrl });

  const c = await make2({ name: "Decor", description: "  Lumânări <b>și</b>\n\n\n\nvaze  ", imageUrl: own });
  assert.equal(c.description, "Lumânări bși/b\n\nvaze");
  assert.equal(c.imageUrl, own);
  await rejects(make2({ name: "X", description: "x".repeat(501) }), "description_too_long");
  await rejects(make2({ name: "X", imageUrl: "https://evil.example/a.jpg" }), "invalid_image");
  await rejects(make2({ name: "X", imageUrl: "https://cdn.test/products/altcineva/a.jpg" }), "invalid_image");
  await rejects(make2({ name: "X", imageUrl: "https://cdn.test/products/u1/../u2/a.jpg" }), "invalid_image");

  const update = (body, uploaderId = "u9") =>
    S.updateStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: c.id, body, rights: PRO, uploaderId, publicUrl });
  // valoarea deja salvată rămâne valabilă și pentru alt utilizator (ex. Adminul care editează doar textul)
  assert.equal((await update({ imageUrl: own, description: "Nou" })).imageUrl, own);
  assert.equal((await update({ imageUrl: null })).imageUrl, null);
  assert.equal((await update({ description: "" })).description, null);

  const tree = S.buildCategoryTree(t.cats);
  assert.deepEqual(Object.keys(tree[0]).filter((k) => ["description", "imageUrl"].includes(k)), ["description", "imageUrl"]);
  // pe Basic: nimic nu se poate schimba
  await rejects(S.updateStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: c.id, body: { description: "x" }, rights: BASIC }), "plan_required");
});

test("categoria ascunsă: produsele ei rămân neatinse (nicio scriere pe Product)", async () => {
  const c = await make({ name: "Sezon" });
  await S.setProductStoreCategories({ db, productId: "p1", categoryIds: [c.id], actor: { vendorId: "v1" }, rights: PRO });
  const before = JSON.stringify(t.products);
  await S.updateStoreCategory({ db, vendorId: "v1", serviceId: "s1", categoryId: c.id, body: { isVisible: false }, rights: PRO });
  assert.equal(JSON.stringify(t.products), before);
  assert.equal(t.links.length, 1, "legătura rămâne; la reafișare produsul reapare în categorie");
  assert.deepEqual(await S.listPublicStoreCategories({ db, serviceId: "s1", vendorId: "v1", rights: PRO }), []);
});
