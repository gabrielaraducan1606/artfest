// Meniul public / previzualizarea: elementele spre categorii șterse sau ascunse nu se afișează (fără linkuri moarte).
// Rulare: npm run test:backend:file -- src/lib/storeBuilder/navigation.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { hiddenCategoryNavigationRefs, navigationWithoutHiddenCategories, visibleCategoryIds } from "./navigation.js";

const cat = (ref) => ({ type: "storeCategory", ref });
const nav = [
  { label: "Acasă", target: { type: "home" } },
  { label: "Căni", target: cat("c1"), children: [{ label: "Mari", target: cat("c1a") }, { label: "Ștearsă", target: cat("gone") }] },
  { label: "Ascunsă", target: cat("hidden"), children: [{ label: "Sub", target: cat("c1a") }] },
  { label: "Doar ștearsă", target: { type: "products" }, children: [{ label: "x", target: cat("gone") }] },
];

test("visibleCategoryIds: categoriile + subcategoriile din arborele vizibil", () => {
  assert.deepEqual([...visibleCategoryIds([{ id: "c1", children: [{ id: "c1a" }] }, { id: "c2", children: [] }])], ["c1", "c1a", "c2"]);
});

test("elementele spre categorii ascunse / șterse dispar; restul rămâne; configurația nu se modifică", () => {
  const original = JSON.stringify(nav);
  const out = navigationWithoutHiddenCategories(nav, new Set(["c1", "c1a"]));
  assert.deepEqual(out, [
    { label: "Acasă", target: { type: "home" } },
    { label: "Căni", target: cat("c1"), children: [{ label: "Mari", target: cat("c1a") }] },
    { label: "Doar ștearsă", target: { type: "products" } },
  ]);
  assert.equal(JSON.stringify(nav), original);
  assert.deepEqual(hiddenCategoryNavigationRefs(nav, ["c1", "c1a"]), [
    { index: 1, childIndex: 1 },
    { index: 2, childIndex: null },
    { index: 3, childIndex: 0 },
  ]);
});
