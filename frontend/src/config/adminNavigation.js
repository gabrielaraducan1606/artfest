// src/config/adminNavigation.js

/*
 * Configurația STATICĂ a drawerului pentru rolul ADMIN - mirror
 * structural al celorlalte navigationByRole. Doar rute reale din App.jsx
 * (blocul /admin cu copiii lui).
 *
 * Taburile interne (Comenzi, Vendori, Produse... în AdminDesktop.jsx;
 * Influenceri, Coduri... în AdminMarketingPage.jsx) sunt adresabile prin
 * ?tab=<id> - ambele pagini citesc ȘI scriu parametrul, deci linkurile de
 * aici deschid direct tabul (inclusiv pe mobil, din drawer). Fără ?tab=
 * se afișează tabul implicit al paginii (ADMIN_DEFAULT_TABS, folosit și la
 * marcarea itemului activ).
 *
 * Nu există în router: „Setări” admin (nicio rută) - omis intenționat.
 * Nu conține JSX, unread counts sau logică de auth.
 */

// tabul afișat când URL-ul nu are ?tab= (marcarea itemului activ)
export const ADMIN_DEFAULT_TABS = Object.freeze({
  "/admin": "adminAllUsers",
  "/admin/marketing": "campaign",
});

export const ADMIN_DASHBOARD_LINK = {
  label: "Dashboard",
  to: "/admin",
  icon: "LayoutGrid",
};

/*
 * Meniul principal Admin (hamburger, desktop + mobil). Inventarul COMPLET al secțiunilor:
 * toate rutele /admin din App.jsx + toate taburile adresabile cu ?tab= din AdminDesktop.jsx
 * (TABS) și AdminMarketingPage.jsx (MARKETING_TAB_IDS). Testul adminNavigation.test.js
 * verifică acoperirea, ca o secțiune nouă să nu rămână fără intrare în meniu.
 */
export const ADMIN_NAV_SECTIONS = [
  {
    key: "marketplace",
    label: "Marketplace",
    icon: "Store",
    items: [
      // „Toate conturile” (tabul implicit al /admin) = Dashboard, accesul rapid de deasupra secțiunilor
      { label: "Useri (clienți)", to: "/admin?tab=users", icon: "UserIcon" },
      { label: "Vendori", to: "/admin?tab=vendors", icon: "Users" },
      { label: "Produse", to: "/admin?tab=products", icon: "Package" },
      { label: "Colecții & promoții", to: "/admin?tab=collections", icon: "Layers" },
      // ce magazine apar în marketplace (eligibil / exclusiv independent / în evaluare)
      { label: "Marketplace și magazine", to: "/admin/marketplace", icon: "Store" },
    ],
  },
  {
    key: "servicii",
    label: "Servicii și abonamente",
    icon: "Crown",
    items: [
      { label: "Planuri de abonament", to: "/admin/vendor-plans", icon: "CreditCard" },
      { label: "Abonamente pe vendori", to: "/admin?tab=vendorPlans", icon: "CreditCard" },
      // abonații Pro/Business reali (plăți, domenii, discuții) - separat de configurarea planurilor
      { label: "Abonamente furnizori", to: "/admin/vendor-subscriptions", icon: "Crown" },
      { label: "Întâlniri și programări", to: "/admin/meetings", icon: "CalendarDays" },
      { label: "Administrare domenii", to: "/admin/domains", icon: "Home" },
    ],
  },
  {
    key: "operatiuni",
    label: "Operațiuni financiare și logistice",
    icon: "ShoppingBag",
    items: [
      { label: "Comenzi", to: "/admin?tab=orders", icon: "ShoppingBag" },
      { label: "Retururi", to: "/admin?tab=returns", icon: "Truck" },
      { label: "Retrageri din contract", to: "/admin?tab=withdrawals", icon: "FileText" },
      { label: "Colete", to: "/admin/pickups", icon: "Package" },
      // starea integrărilor de curierat (Sameday + ulterior alți curieri)
      { label: "Curieri", to: "/admin/couriers", icon: "Truck" },
      { label: "Facturare", to: "/admin/billing", icon: "Receipt" },
    ],
  },
  {
    key: "evenimente",
    label: "Târg și evenimente",
    icon: "Gift",
    items: [
      { label: "Târg Artfest", to: "/admin?tab=artfestFair", icon: "Gift" },
      { label: "Secret Santa", to: "/admin?tab=secretSanta", icon: "Gift" },
    ],
  },
  {
    key: "marketing",
    label: "Marketing",
    icon: "Megaphone",
    items: [
      { label: "Email conturi", to: "/admin/marketing?tab=campaign", icon: "MessageSquare" },
      { label: "Preferințe utilizatori", to: "/admin/marketing?tab=prefs", icon: "Settings" },
      { label: "Abonați newsletter", to: "/admin/marketing?tab=newsletter", icon: "Bell" },
      { label: "Waitlist servicii digitale", to: "/admin/marketing?tab=digitalWaitlist", icon: "UserPlus" },
      { label: "Waitlist marketplace", to: "/admin/marketing?tab=marketplaceWaitlist", icon: "UserPlus" },
      { label: "Ambasadori", to: "/admin/marketing?tab=ambassadors", icon: "Heart" },
      // Program afiliere + Profiluri Creators (subtaburi); badge = profiluri Creators în verificare
      { label: "Influenceri", to: "/admin/marketing?tab=influencers", icon: "Sparkles", badgeKey: "creatorsPending" },
      { label: "Coduri de reducere", to: "/admin/marketing?tab=vendorDiscountCodes", icon: "Percent" },
      { label: "Campanii vendori", to: "/admin/marketing?tab=vendorCampaigns", icon: "Megaphone" },
    ],
  },
  {
    key: "sistem",
    label: "Sistem",
    icon: "Settings",
    items: [
      { label: "Politici / consimțăminte", to: "/admin?tab=policies", icon: "FileText" },
      { label: "Jurnal emailuri", to: "/admin?tab=emails", icon: "MessageSquare" },
      { label: "Mentenanță", to: "/admin/maintenance", icon: "Wrench" },
      { label: "Incidente", to: "/admin/incidents", icon: "AlertTriangle" },
      // costuri AI estimate, protecții, configurarea AI (AdminAiUsagePage)
      { label: "Consum AI", to: "/admin/ai-usage", icon: "Activity" },
    ],
  },
  {
    key: "suport",
    label: "Suport",
    icon: "LifeBuoy",
    items: [
      { label: "Asistență admin", to: "/admin/support", icon: "LifeBuoy" },
    ],
  },
];

/*
 * Itemul activ în meniul admin: lipsa ?tab= = tabul implicit al paginii,
 * ca „Dashboard” să nu fie marcat activ și pe /admin?tab=orders, iar
 * „Email & newsletter” să nu fie activ pe /admin/marketing?tab=influencers.
 */
export function withAdminDefaultTab(to, pathname, search) {
  const [path, query = ""] = String(to || "").split("?");
  const params = new URLSearchParams(query);
  const defaultTab = ADMIN_DEFAULT_TABS[path];
  if (defaultTab && !params.get("tab")) params.set("tab", defaultTab);

  const current = new URLSearchParams(search || "");
  const currentDefault = ADMIN_DEFAULT_TABS[pathname];
  if (currentDefault && !current.get("tab")) current.set("tab", currentDefault);

  return {
    to: `${path}${params.toString() ? `?${params}` : ""}`,
    search: current.toString() ? `?${current}` : "",
  };
}

// eticheta paginii curente (header-ul admin pe mobil)
export function getAdminPageLabel(pathname, search) {
  const all = [ADMIN_DASHBOARD_LINK, ...ADMIN_NAV_SECTIONS.flatMap((s) => s.items)];
  for (const item of all) {
    const { to, search: effectiveSearch } = withAdminDefaultTab(item.to, pathname, search);
    const [path, query = ""] = to.split("?");
    if (pathname !== path && !pathname.startsWith(`${path}/`)) continue;
    const wanted = new URLSearchParams(query);
    const current = new URLSearchParams(effectiveSearch);
    if ([...wanted.entries()].every(([k, v]) => current.get(k) === v)) {
      return item === ADMIN_DASHBOARD_LINK ? "Dashboard" : item.label;
    }
  }
  return "Admin";
}
