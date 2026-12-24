// Categorii individuale + meniu Store Builder (logică pură, fără rețea).
// Rulare: node --test src/features/storeCategories/storeCategories.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  categoryMenuLabel,
  expandedRootIds,
  findActiveCategory,
  formStoreCategoriesPending,
  isIndependentStore,
  productStoreCategoriesUrl,
  reorderedIds,
  sameSelection,
  selectedNames,
  storeCategoriesUrl,
  toggleCategory,
  withoutStoreCategoryFields,
} from "./storeCategoriesLogic.js";
import {
  MENU_LIMITS,
  addNavChild,
  addNavItem,
  moveNavItem,
  navItemFromStoreCategory,
  navTargetFromKey,
  navTargetKey,
  navTargetOptions,
  navigationChanged,
  removeNavItem,
  updateNavItem,
} from "../storeBuilder/storeBuilderLogic.js";
import { checkProductForPublish } from "../../utils/productPublishCheck.js";
import { parseStoreConfig } from "../../../../backend/src/lib/storeBuilder/configSchema.js";
import { createDefaultConfig } from "../../../../backend/src/lib/storeBuilder/catalog.js";

const TREE = [
  { id: "c1", name: "Cadouri", slug: "cadouri", children: [{ id: "c1a", name: "Pentru mama", slug: "pentru-mama" }] },
  { id: "c2", name: "Decor", slug: "decor", children: [] },
];

test("adrese API separate pentru vânzător și Admin", () => {
  assert.equal(storeCategoriesUrl({ serviceId: "s 1" }), "/api/vendors/me/store-categories/stores/s%201");
  assert.equal(storeCategoriesUrl({ serviceId: "s1", admin: true }), "/api/admin/store-categories/stores/s1");
  assert.equal(productStoreCategoriesUrl({ productId: "p1" }), "/api/vendors/me/store-categories/products/p1");
  assert.equal(productStoreCategoriesUrl({ productId: "p1", admin: true }), "/api/admin/products/p1/store-categories");
});

test("selecție multiplă cu limită pe produs", () => {
  let sel = [];
  for (let i = 0; i < 10; i++) sel = toggleCategory(sel, `c${i}`).next;
  const over = toggleCategory(sel, "c10");
  assert.equal(over.limited, true);
  assert.equal(over.next.length, 10);
  assert.deepEqual(toggleCategory(["a", "b"], "a").next, ["b"]);
  assert.equal(sameSelection(["a", "b"], ["b", "a"]), true);
  assert.deepEqual(selectedNames(TREE, ["c1a", "c2"]), ["Pentru mama", "Decor"]);
  assert.deepEqual(reorderedIds([{ id: "a" }, { id: "b" }], "b", -1), ["b", "a"]);
  assert.equal(reorderedIds([{ id: "a" }], "a", 1), null);
});

test("INDEPENDENT_ONLY: „Categorii Artfest” ascunse și opționale la publicare; celelalte statusuri le cer", () => {
  assert.equal(isIndependentStore("INDEPENDENT_ONLY"), true);
  assert.equal(isIndependentStore("ELIGIBLE"), false);
  assert.equal(isIndependentStore("PENDING_REVIEW"), false);
  const codes = (opts) => checkProductForPublish({ title: "x" }, opts).errors.map((e) => e.code);
  assert.ok(codes({}).includes("CATEGORY_MISSING"));
  assert.ok(!codes({ artfestCategoryOptional: true }).includes("CATEGORY_MISSING"));
});

test("formularul: selecția se trimite separat, niciodată în corpul produsului", () => {
  assert.equal(formStoreCategoriesPending({ storeCategoryIds: ["c1"], storeCategoryIdsChanged: true }), true);
  assert.equal(formStoreCategoriesPending({ storeCategoryIds: ["c1"], storeCategoryIdsChanged: false }), false);
  assert.deepEqual(
    withoutStoreCategoryFields({ title: "t", category: "decor", storeCategoryIds: ["c1"], storeCategoryIdsChanged: true, artfestCategoryOptional: true }),
    { title: "t", category: "decor" },
    "categoria Artfest existentă rămâne în corp (nu se șterge)"
  );
});

test("filtrul public: categoria activă din adresă (principală sau subcategorie); necunoscută => fără filtru", () => {
  assert.equal(findActiveCategory(TREE, "cadouri").active.id, "c1");
  const sub = findActiveCategory(TREE, "pentru-mama");
  assert.deepEqual([sub.active.id, sub.root.id], ["c1a", "c1"]);
  assert.equal(findActiveCategory(TREE, "inexistenta").active, null);
  assert.equal(findActiveCategory([], "cadouri").active, null, "Basic: nicio categorie publică");
});

test("meniu: destinații, submeniuri, limite; configurația rezultată trece validarea backendului", () => {
  const config = createDefaultConfig("elegant");
  const options = navTargetOptions({ config, storeCategories: TREE, collections: [{ id: "col1", title: "Vara" }] });
  assert.ok(options.some((o) => o.key === "storeCategory:c1a" && o.label === "Cadouri › Pentru mama"));
  assert.deepEqual(navTargetFromKey(navTargetKey({ type: "storeCategory", ref: "c1" })), { type: "storeCategory", ref: "c1" });
  assert.deepEqual(navTargetFromKey("home"), { type: "home" });

  let nav = addNavItem(config.navigation, navItemFromStoreCategory(TREE[0]));
  assert.equal(nav.at(-1).children[0].target.ref, "c1a");
  nav = addNavChild(nav, 0, { label: "Decor", target: { type: "storeCategory", ref: "c2" } });
  nav = updateNavItem(nav, 0, { label: "Start" });
  nav = updateNavItem(nav, 0, { label: "Decor nou" }, 0);
  nav = moveNavItem(nav, nav.length - 1, -1);
  assert.equal(nav[0].children[0].label, "Decor nou");
  assert.ok(navigationChanged(nav, config.navigation));
  assert.equal(navigationChanged(structuredClone(nav), nav), false);

  const parsed = parseStoreConfig({ ...config, navigation: nav });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.issues));

  // limite: 8 elemente, 20 în submeniu
  let many = config.navigation;
  for (let i = 0; i < 20; i++) many = addNavItem(many);
  assert.equal(many.length, MENU_LIMITS.items);
  let kids = config.navigation;
  for (let i = 0; i < 30; i++) kids = addNavChild(kids, 0);
  assert.equal(kids[0].children.length, 20);
  assert.equal(parseStoreConfig({ ...config, navigation: kids }).ok, true);
  const tooMany = [{ ...kids[0], children: [...kids[0].children, kids[0].children[0]] }];
  assert.equal(parseStoreConfig({ ...config, navigation: tooMany }).ok, false, "backendul refuză peste 20");

  // ștergerea ultimului copil elimină submeniul
  const one = addNavChild(config.navigation, 1);
  assert.equal(removeNavItem(one, 1, 0)[1].children, undefined);
});

test("editarea categoriei: trimite doar ce s-a schimbat; imaginea poate fi ștearsă", async () => {
  const { categoryEditPayload } = await import("./storeCategoriesLogic.js");
  const c = { name: "Căni", description: "Vechi", imageUrl: "https://cdn/products/u1/a.jpg" };
  assert.deepEqual(categoryEditPayload(c, { ...c }), {});
  assert.deepEqual(categoryEditPayload(c, { ...c, name: " Căni mari " }), { name: "Căni mari" });
  assert.deepEqual(categoryEditPayload(c, { ...c, description: "  " }), { description: null });
  assert.deepEqual(categoryEditPayload(c, { ...c, imageUrl: null }), { imageUrl: null });
  assert.deepEqual(categoryEditPayload({ name: "X" }, { name: "X", description: "Nou", imageUrl: "https://cdn/products/u1/b.jpg" }), {
    description: "Nou",
    imageUrl: "https://cdn/products/u1/b.jpg",
  });
});

test("AI și INDEPENDENT_ONLY: categoria Artfest nu se completează; valoarea existentă rămâne neschimbată", async () => {
  const { artfestCategoryFromAi } = await import("./storeCategoriesLogic.js");
  // magazin independent: produs nou rămâne fără categorie; produsul existent își păstrează categoria
  assert.equal(artfestCategoryFromAi({ current: "", suggested: "decoratiuni_casa", independent: true }), "");
  assert.equal(artfestCategoryFromAi({ current: "bijuterii", suggested: "decoratiuni_casa", independent: true, onlyIfEmpty: false }), "bijuterii");
  // marketplace: regula existentă (doar dacă e goală / înlocuiește)
  assert.equal(artfestCategoryFromAi({ current: "", suggested: "decoratiuni_casa" }), "decoratiuni_casa");
  assert.equal(artfestCategoryFromAi({ current: "bijuterii", suggested: "decoratiuni_casa" }), "bijuterii");
  assert.equal(artfestCategoryFromAi({ current: "bijuterii", suggested: "decoratiuni_casa", onlyIfEmpty: false }), "decoratiuni_casa");
  assert.equal(artfestCategoryFromAi({ current: "bijuterii", suggested: "", onlyIfEmpty: false }), "bijuterii");
});

test("Smart Listing: propunerea AI nu atinge categoria Artfest când e exclusă (INDEPENDENT_ONLY)", async () => {
  const { ARTFEST_CATEGORY_FIELDS, applyProposalToDraft } = await import("../smartListing/smartListingProposal.js");
  const proposal = {
    fields: {
      title: { value: "Cană", status: "applied" },
      category: { value: "decoratiuni_casa", status: "applied" },
      additionalCategories: { value: ["cadouri"], status: "applied" },
    },
  };
  const applied = applyProposalToDraft({ title: "", category: "" }, proposal, { skipFields: ARTFEST_CATEGORY_FIELDS });
  assert.equal(applied.draft.category, "");
  assert.equal(applied.draft.title, "Cană");
  assert.equal([...applied.conflicts, ...applied.hints].some((x) => ARTFEST_CATEGORY_FIELDS.includes(x.field)), false);
  const kept = applyProposalToDraft({ title: "x", category: "bijuterii" }, proposal, { skipFields: ARTFEST_CATEGORY_FIELDS });
  assert.equal(kept.draft.category, "bijuterii");
  // fără excludere: comportamentul existent (categoria goală se completează)
  assert.equal(applyProposalToDraft({ title: "", category: "" }, proposal).draft.category, "decoratiuni_casa");
});

test("meniul public de categorii: eticheta și grupurile deschise", () => {
  const sub = { id: "c2", name: "Pictate", slug: "pictate" };
  const root = { id: "c1", name: "Căni", slug: "cani", children: [sub] };
  const plain = { id: "c3", name: "Lumânări", slug: "lumanari", children: [] };
  assert.equal(categoryMenuLabel(null, null), "Toate produsele");
  assert.equal(categoryMenuLabel(root, root), "Căni");
  assert.equal(categoryMenuLabel(sub, root), "Căni › Pictate");
  // grupul categoriei active se deschide; celelalte rămân cum le-a lăsat clientul
  assert.deepEqual(expandedRootIds([], root), ["c1"]);
  assert.deepEqual(expandedRootIds(["c1"], root), ["c1"]);
  assert.deepEqual(expandedRootIds(["c9"], root), ["c9", "c1"]);
  assert.deepEqual(expandedRootIds(["c9"], plain), ["c9"]); // fără subcategorii: nimic de deschis
  assert.deepEqual(expandedRootIds(["c9"], null), ["c9"]);
  // același filtru ca înainte: o categorie necunoscută / ascunsă din adresă = toate produsele
  assert.deepEqual(findActiveCategory([root], "ascunsa"), { active: null, root: null });
  assert.deepEqual(findActiveCategory([root], "pictate"), { active: sub, root });
});
