// backend/src/lib/storeBuilder/navigation.js
//
// Regula unică (backend: resolvePublicStore; frontend: previzualizarea din Store Builder) pentru elementele de
// meniu care trimit la o categorie individuală a magazinului:
//  - categoria ștearsă sau ascunsă (inclusiv subcategoria al cărei părinte e ascuns) => elementul nu se
//    afișează (fără linkuri moarte); elementul principal scos își ia și submeniul cu el;
//  - configurația salvată NU se modifică: la reafișarea categoriei, elementul revine;
//  - elementele vechi spre categoriile GENERALE Artfest (target „category”) nu se afișează: magazinul
//    independent folosește doar categoriile individuale ale furnizorului (rămân salvate, nu se șterg).
// Fără Prisma: fișierul e importat și de frontend.

/** Id-urile categoriilor afișabile public, dintr-un arbore buildCategoryTree(rows, { visibleOnly: true }). */
export function visibleCategoryIds(tree = []) {
  const ids = new Set();
  for (const root of tree || []) {
    if (!root?.id) continue;
    ids.add(root.id);
    for (const child of root.children || []) if (child?.id) ids.add(child.id);
  }
  return ids;
}

const usable = (target, ids) => {
  if (target?.type === "category") return false; // taxonomia generală Artfest
  return target?.type !== "storeCategory" || ids.has(String(target.ref || ""));
};

/**
 * @param {Array} navigation  meniul din configurație
 * @param {Set<string>|string[]} visibleIds  categoriile vizibile ale magazinului
 */
export function navigationWithoutHiddenCategories(navigation = [], visibleIds = new Set()) {
  const ids = visibleIds instanceof Set ? visibleIds : new Set(visibleIds || []);
  const out = [];
  for (const item of navigation || []) {
    if (!usable(item?.target, ids)) continue;
    if (!Array.isArray(item.children)) {
      out.push(item);
      continue;
    }
    const children = item.children.filter((child) => usable(child?.target, ids));
    const { children: _omit, ...rest } = item;
    out.push(children.length ? { ...rest, children } : rest);
  }
  return out;
}

/** Elementele (și subelementele) care trimit la o categorie inexistentă / ascunsă - pentru avertismentul din editor. */
export function hiddenCategoryNavigationRefs(navigation = [], visibleIds = new Set()) {
  const ids = visibleIds instanceof Set ? visibleIds : new Set(visibleIds || []);
  const refs = [];
  (navigation || []).forEach((item, index) => {
    if (!usable(item?.target, ids)) refs.push({ index, childIndex: null });
    (item?.children || []).forEach((child, childIndex) => {
      if (!usable(child?.target, ids)) refs.push({ index, childIndex });
    });
  });
  return refs;
}
