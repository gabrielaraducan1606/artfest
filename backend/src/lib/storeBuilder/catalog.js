// backend/src/lib/storeBuilder/catalog.js
//
// Ce poate alege un vânzător în Store Builder: șabloane, fonturi, secțiuni și configurația de pornire.
// Modul PUR (fără importuri), folosit și de frontend (import relativ, ca lib/contactInfoGuard.js).
//
// Un șablon nou = o intrare în TEMPLATES + stilul lui în
// frontend/src/features/storeBuilder/Storefront.module.css, dacă are variante de layout noi.
// Configurația salvată conține doar cheia șablonului, deci layoutul nu poate fi injectat de client.

export const CONFIG_SCHEMA_VERSION = 1;

export const LIMITS = Object.freeze({
  sections: 12,
  pages: 8,
  navigation: 8,
  navigationChildren: 20, // submeniu (un singur nivel), doar Pro / Business
  productIds: 24,
  collectionIds: 12,
  categoryKeys: 12,
});

// doar fonturi prezente pe dispozitiv: fără cereri către terți (viteză, GDPR)
export const FONTS = Object.freeze({
  modern: { label: "Modern", stack: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif' },
  clasic: { label: "Clasic", stack: 'Georgia, "Times New Roman", serif' },
  editorial: { label: "Editorial", stack: '"Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif' },
  prietenos: { label: "Prietenos", stack: '"Trebuchet MS", "Segoe UI", Verdana, sans-serif' },
});

export const SECTION_TYPES = Object.freeze({
  hero: { label: "Banner principal" },
  featured_products: { label: "Produse recomandate" },
  categories: { label: "Categorii" },
  collections: { label: "Colecții" },
  about: { label: "Despre noi" },
  text: { label: "Text liber" },
  contact: { label: "Contact" },
});

const DEFAULT_SETTINGS = {
  hero: () => ({ title: "", subtitle: "", buttonLabel: "Vezi produsele", imageUrl: null }),
  featured_products: () => ({ title: "Produse recomandate", mode: "latest", productIds: [], limit: 8 }),
  categories: () => ({ title: "Categorii", categoryKeys: [] }),
  collections: () => ({ title: "Colecții", collectionIds: [] }),
  about: () => ({ title: "Despre noi", body: "", imageUrl: null }),
  text: () => ({ title: "", body: "" }),
  contact: () => ({ title: "Contact", body: "" }),
};

export function createSection(type, id = type) {
  if (!Object.hasOwn(DEFAULT_SETTINGS, type)) throw new Error(`secțiune necunoscută: ${type}`);
  return { id, type, visible: true, settings: DEFAULT_SETTINGS[type]() };
}

/*
 * layout = structura (nu doar culorile): antet, banner, prezentarea produselor, ritmul secțiunilor.
 * tier: "standard" = orice plan care poate publica; "premium" = cere dreptul canUsePremiumTemplates.
 */
export const TEMPLATES = Object.freeze({
  elegant: {
    key: "elegant",
    name: "Elegant",
    description: "Antet centrat, banner pe toată lățimea și produse prezentate mare, cu mult spațiu între ele.",
    tier: "standard",
    layout: { header: "centered", hero: "overlay", products: "spacious", about: "centered" },
    branding: { primaryColor: "#7a5c46", secondaryColor: "#f5efe8", headingFont: "editorial", bodyFont: "clasic" },
    sections: ["hero", "about", "featured_products", "collections", "contact"],
  },
  minimalist: {
    key: "minimalist",
    name: "Minimalist",
    description: "Antet compact, titlu fără imagine mare și o grilă densă, în care produsele apar imediat.",
    tier: "standard",
    layout: { header: "compact", hero: "plain", products: "dense", about: "narrow" },
    branding: { primaryColor: "#1f2937", secondaryColor: "#f3f4f6", headingFont: "modern", bodyFont: "modern" },
    sections: ["hero", "featured_products", "categories", "about", "contact"],
  },
  creativ: {
    key: "creativ",
    name: "Creativ",
    description: "Antet colorat, banner împărțit în două și un mozaic în care primul produs iese în evidență.",
    tier: "standard",
    layout: { header: "bold", hero: "split", products: "mosaic", about: "card" },
    branding: { primaryColor: "#b4305a", secondaryColor: "#fff1d6", headingFont: "prietenos", bodyFont: "modern" },
    sections: ["hero", "categories", "featured_products", "collections", "about", "contact"],
  },
});

export const DEFAULT_TEMPLATE_KEY = "elegant";
export const isTemplateKey = (key) => typeof key === "string" && Object.hasOwn(TEMPLATES, key);

const DEFAULT_NAVIGATION = [
  { label: "Acasă", target: { type: "home" } },
  { label: "Produse", target: { type: "products" } },
  { label: "Despre noi", target: { type: "about" } },
  { label: "Contact", target: { type: "contact" } },
];

/** storeName gol / logoUrl null = se preiau din magazinul Artfest. */
export function createDefaultConfig(templateKey = DEFAULT_TEMPLATE_KEY) {
  const template = TEMPLATES[isTemplateKey(templateKey) ? templateKey : DEFAULT_TEMPLATE_KEY];
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    templateKey: template.key,
    branding: { storeName: "", logoUrl: null, ...template.branding },
    sections: template.sections.map((type) => createSection(type)),
    navigation: structuredClone(DEFAULT_NAVIGATION),
    pages: [],
    contact: { email: "", phone: "" },
    social: { instagram: "", facebook: "", tiktok: "", pinterest: "", youtube: "" },
    footer: { text: "" },
    seo: { title: "", description: "", imageUrl: null },
  };
}

/**
 * Schimbă șablonul fără să piardă munca vânzătorului: textele și setările secțiunilor rămân.
 * Culorile, fonturile și ordinea secțiunilor trec pe noul șablon doar dacă erau cele implicite.
 */
export function switchTemplate(config, templateKey) {
  if (!isTemplateKey(templateKey) || templateKey === config.templateKey) return config;
  const from = TEMPLATES[config.templateKey];
  const to = TEMPLATES[templateKey];

  const branding = { ...config.branding };
  for (const key of Object.keys(to.branding)) {
    if (!from || branding[key] === from.branding[key]) branding[key] = to.branding[key];
  }

  const untouchedOrder =
    from &&
    config.sections.every((s) => s.visible) &&
    config.sections.map((s) => s.id).join() === from.sections.join();

  const byId = new Map(config.sections.map((s) => [s.id, s]));
  let sections = config.sections;
  if (untouchedOrder) {
    sections = to.sections.map((type) => byId.get(type) || createSection(type));
    // o secțiune completată, dar absentă din noul șablon, nu se pierde: rămâne ascunsă la final
    const edited = config.sections.filter(
      (s) => !to.sections.includes(s.id) && JSON.stringify(s) !== JSON.stringify(createSection(s.type))
    );
    sections = [...sections, ...edited.map((s) => ({ ...s, visible: false }))];
  }

  return { ...config, templateKey, branding, sections };
}

/** Culoarea textului pus peste o culoare aleasă de vânzător, după contrast (WCAG). */
export function readableTextOn(hex) {
  const channel = (i) => {
    const v = parseInt(String(hex).slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return 1.05 / (luminance + 0.05) >= (luminance + 0.05) / 0.0603 ? "#ffffff" : "#1a1a1a";
}
