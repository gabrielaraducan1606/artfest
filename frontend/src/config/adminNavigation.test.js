// Meniul principal Admin (panoul lateral): inventarul complet al secțiunilor.
// Sursele adevărului: rutele /admin din App.jsx, TABS din AdminDesktop.jsx, MARKETING_TAB_IDS
// din AdminMarketingPage.jsx. O secțiune nouă fără intrare în meniu face testul să pice.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ADMIN_DASHBOARD_LINK,
  ADMIN_NAV_SECTIONS,
  ADMIN_DEFAULT_TABS,
  getAdminPageLabel,
  withAdminDefaultTab,
} from "./adminNavigation.js";

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const items = ADMIN_NAV_SECTIONS.flatMap((s) => s.items);
const all = [ADMIN_DASHBOARD_LINK, ...items];
// destinațiile efective (fără ?tab= = tabul implicit al paginii)
const targets = new Set(all.map((i) => withAdminDefaultTab(i.to, "", "").to));

function adminChildRoutes() {
  const app = read("../App.jsx");
  const start = app.indexOf('path="/admin"');
  assert.ok(start > 0, "blocul /admin din App.jsx");
  // copiii direcți ai blocului /admin: path="..." fără slash inițial, până la următoarea rută de top
  const block = app.slice(start, start + 12000);
  const end = block.search(/\n {10}<\/Route>/);
  return [...block.slice(0, end > 0 ? end : undefined).matchAll(/path="([a-z][a-z0-9-]*)"/g)].map((m) => `/admin/${m[1]}`);
}

test("fiecare rută /admin din App.jsx are o intrare în meniu", () => {
  const routes = adminChildRoutes();
  assert.ok(routes.length >= 13, `rute găsite: ${routes.join(", ")}`);
  const paths = new Set([...targets].map((t) => t.split("?")[0]));
  for (const route of routes) assert.ok(paths.has(route), `lipsește din meniu: ${route}`);
});

test("fiecare tab din Dashboard (AdminDesktop TABS) are o intrare (implicitul = Dashboard)", () => {
  const src = read("../pages/Admin/AdminDesktop/AdminDesktop.jsx");
  const tabsBlock = src.slice(src.indexOf("const TABS = ["), src.indexOf("];", src.indexOf("const TABS = [")));
  const ids = [...tabsBlock.matchAll(/id:\s*"([a-zA-Z]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 13, `taburi: ${ids.join(", ")}`);
  assert.ok(ids.includes(ADMIN_DEFAULT_TABS["/admin"]));
  for (const id of ids) assert.ok(targets.has(`/admin?tab=${id}`), `lipsește tabul Dashboard: ${id}`);
});

test("fiecare tab din Marketing (MARKETING_TAB_IDS) are o intrare", () => {
  const src = read("../pages/Admin/AdminMarketing/AdminMarketingPage.jsx");
  const block = src.slice(src.indexOf("const MARKETING_TAB_IDS = ["), src.indexOf("];", src.indexOf("const MARKETING_TAB_IDS = [")));
  const ids = [...block.matchAll(/"([a-zA-Z]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 9, `taburi: ${ids.join(", ")}`);
  for (const id of ids) assert.ok(targets.has(`/admin/marketing?tab=${id}`), `lipsește tabul Marketing: ${id}`);
});

test("fără dubluri: o destinație și o etichetă apar o singură dată; un singur item activ pe pagină", () => {
  const dest = all.map((i) => withAdminDefaultTab(i.to, "", "").to);
  assert.equal(new Set(dest).size, dest.length, "destinații duplicate");
  const labels = all.map((i) => i.label);
  assert.equal(new Set(labels).size, labels.length, "etichete duplicate");
  // pe fiecare destinație, exact un item se potrivește (pagina activă evidențiată fără ambiguitate)
  for (const d of dest) {
    const [pathname, query = ""] = d.split("?");
    const search = query ? `?${query}` : "";
    const label = getAdminPageLabel(pathname, search);
    assert.ok(labels.includes(label), `${d} -> ${label}`);
  }
  assert.equal(getAdminPageLabel("/admin", ""), "Dashboard");
  assert.equal(getAdminPageLabel("/admin", "?tab=orders"), "Comenzi");
  assert.equal(getAdminPageLabel("/admin/marketing", ""), "Email conturi");
  assert.equal(getAdminPageLabel("/admin/couriers", ""), "Curieri");
});

test("grupurile cerute există și badge-ul Creators e păstrat", () => {
  const labels = ADMIN_NAV_SECTIONS.map((s) => s.label);
  for (const l of ["Marketplace", "Servicii și abonamente", "Operațiuni financiare și logistice", "Marketing", "Sistem"]) {
    assert.ok(labels.includes(l), `grup: ${l}`);
  }
  assert.equal(items.find((i) => i.badgeKey === "creatorsPending")?.label, "Influenceri");
});
