// backend/src/lib/storeBuilder/configSchema.js
//
// Validarea STRICTĂ a configurației unui magazin independent: chei necunoscute refuzate, doar text
// simplu (fără HTML), culori hex, fonturi și șabloane din catalog, linkuri sociale doar https pe
// domeniul rețelei. Nu există niciun câmp pentru HTML, CSS sau JavaScript.
//
// Apartenența produselor, colecțiilor și imaginilor se verifică separat, în DB
// (services/storeBuilder/independentStoreService.js).

import { z } from "zod";
import { CATEGORY_SET } from "../../constants/categories.js";
import { CONFIG_SCHEMA_VERSION, FONTS, LIMITS, TEMPLATES } from "./catalog.js";

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const HTML_TAG = /<\s*[a-z!/?]/i; // „Preț < 100 lei” rămâne permis

const text = (max) =>
  z
    .string()
    .trim()
    .max(max, `Textul poate avea cel mult ${max} de caractere.`)
    .refine((v) => !HTML_TAG.test(v), "Folosește doar text simplu, fără cod HTML.")
    .refine((v) => !CONTROL_CHARS.test(v), "Textul conține caractere nepermise.");

const color = z.string().regex(/^#[0-9a-f]{6}$/i, "Alege o culoare validă.").transform((v) => v.toLowerCase());
const keyOf = (object) => z.enum(Object.keys(object));
const uniqueList = (item, max) =>
  z.array(item).max(max, `Poți alege cel mult ${max}.`).refine((v) => new Set(v).size === v.length, "Lista conține dubluri.");

const refId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const localId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
const categoryKey = z.string().refine((v) => CATEGORY_SET.has(v), "Categorie necunoscută.");
const image = z.string().url().max(1000).startsWith("https://").nullable();
export const SEO_PRODUCTS_MAX = 300;

const section = (type, settings) =>
  z.object({ id: localId, type: z.literal(type), visible: z.boolean(), settings: z.object(settings).strict() }).strict();

const sectionSchema = z.discriminatedUnion("type", [
  section("hero", { title: text(120), subtitle: text(240), buttonLabel: text(40), imageUrl: image }),
  section("featured_products", {
    title: text(120),
    mode: z.enum(["latest", "selected"]),
    productIds: uniqueList(refId, LIMITS.productIds),
    limit: z.number().int().min(1).max(LIMITS.productIds),
  }),
  section("categories", { title: text(120), categoryKeys: uniqueList(categoryKey, LIMITS.categoryKeys) }),
  section("collections", { title: text(120), collectionIds: uniqueList(refId, LIMITS.collectionIds) }),
  section("about", { title: text(120), body: text(4000), imageUrl: image }),
  section("text", { title: text(120), body: text(4000) }),
  section("contact", { title: text(120), body: text(1000) }),
]);

const target = z.discriminatedUnion("type", [
  ...["home", "products", "about", "contact"].map((type) => z.object({ type: z.literal(type) }).strict()),
  z.object({ type: z.literal("category"), ref: categoryKey }).strict(),
  z.object({ type: z.literal("collection"), ref: refId }).strict(),
  z.object({ type: z.literal("page"), ref: localId }).strict(),
  // categorie individuală a magazinului (StoreCategory, id cuid) - doar Pro / Business
  z.object({ type: z.literal("storeCategory"), ref: refId }).strict(),
]);

const navLabel = () => text(40).pipe(z.string().min(1, "Scrie numele din meniu."));
const navChild = z.object({ label: navLabel(), target }).strict();
const navItem = z
  .object({ label: navLabel(), target, children: z.array(navChild).max(LIMITS.navigationChildren).optional() })
  .strict();

/** Elementele meniului, cu submeniuri, într-o listă plată (pentru verificări). */
export function flattenNavigation(navigation = []) {
  return navigation.flatMap((item) => [item, ...(item.children || [])]);
}

// paginile magazinului care vor exista pe domeniul propriu
const RESERVED_PAGE_SLUGS = new Set([
  "api", "produse", "produs", "categorie", "categorii", "colectie", "colectii", "despre", "contact",
  "cos", "checkout", "comanda", "comenzi", "cont", "login", "retur", "termeni", "confidentialitate", "cookies", "sitemap",
]);

const page = z
  .object({
    id: localId,
    slug: z
      .string()
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Adresa paginii poate conține litere mici, cifre și cratimă.")
      .max(60)
      .refine((v) => !RESERVED_PAGE_SLUGS.has(v), "Această adresă este rezervată."),
    title: text(120).pipe(z.string().min(1, "Scrie titlul paginii.")),
    body: text(10000),
    visible: z.boolean(),
  })
  .strict();

function socialUrl(hosts) {
  return z
    .string()
    .trim()
    .max(300)
    .refine((value) => {
      if (value === "") return true;
      try {
        const url = new URL(value);
        const host = url.hostname.replace(/^(www|m)\./, "");
        return url.protocol === "https:" && !url.username && !url.password && !url.port && hosts.includes(host);
      } catch {
        return false;
      }
    }, `Adaugă linkul complet, de forma https://${hosts[0]}/…`);
}

export const storeConfigSchema = z
  .object({
    schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
    templateKey: keyOf(TEMPLATES),
    branding: z
      .object({
        storeName: text(80),
        logoUrl: image,
        primaryColor: color,
        secondaryColor: color,
        headingFont: keyOf(FONTS),
        bodyFont: keyOf(FONTS),
      })
      .strict(),
    sections: z.array(sectionSchema).max(LIMITS.sections),
    navigation: z.array(navItem).max(LIMITS.navigation),
    pages: z.array(page).max(LIMITS.pages),
    contact: z
      .object({
        email: z.union([z.literal(""), z.string().trim().email("Adresa de email nu este validă.").max(254)]),
        phone: z.string().trim().regex(/^(\+?[0-9][0-9 ().-]{5,24})?$/, "Numărul de telefon nu este valid."),
      })
      .strict(),
    social: z
      .object({
        instagram: socialUrl(["instagram.com"]),
        facebook: socialUrl(["facebook.com"]),
        tiktok: socialUrl(["tiktok.com"]),
        pinterest: socialUrl(["pinterest.com", "ro.pinterest.com"]),
        youtube: socialUrl(["youtube.com"]),
      })
      .strict(),
    // hidePlatformCredit: alegerea Business (white-label); aplicată DOAR cu dreptul (storeBuilder/publishRight.js)
    footer: z.object({ text: text(500), hidePlatformCredit: z.boolean().optional() }).strict(),
    seo: z
      .object({
        title: text(70),
        description: text(170),
        imageUrl: image,
        // opțional: titlu / descriere diferite pentru produse pe ACEST domeniu (marketplace-ul rămâne neatins);
        // gol = titlul și descrierea produsului
        products: z
          .array(z.object({ productId: refId, title: text(70), description: text(170) }).strict())
          .max(SEO_PRODUCTS_MAX, `Poți personaliza cel mult ${SEO_PRODUCTS_MAX} de produse.`)
          .refine((v) => new Set(v.map((x) => x.productId)).size === v.length, "Un produs apare de două ori.")
          .optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const unique = (items, key, path) => {
      const seen = new Set();
      items.forEach((item, i) => {
        if (seen.has(item[key])) ctx.addIssue({ code: "custom", path: [path, i, key], message: "Valoare folosită de două ori." });
        seen.add(item[key]);
      });
    };
    unique(config.sections, "id", "sections");
    unique(config.pages, "id", "pages");
    unique(config.pages, "slug", "pages");

    const pageIds = new Set(config.pages.map((p) => p.id));
    config.navigation.forEach((item, i) => {
      if (item.target.type === "page" && !pageIds.has(item.target.ref)) {
        ctx.addIssue({ code: "custom", path: ["navigation", i, "target", "ref"], message: "Pagina din meniu nu mai există." });
      }
      (item.children || []).forEach((child, j) => {
        if (child.target.type === "page" && !pageIds.has(child.target.ref)) {
          ctx.addIssue({ code: "custom", path: ["navigation", i, "children", j, "target", "ref"], message: "Pagina din meniu nu mai există." });
        }
      });
    });
  });

/** @returns {{ ok: true, config: object } | { ok: false, issues: { path: string, message: string }[] }} */
export function parseStoreConfig(input) {
  const result = storeConfigSchema.safeParse(input);
  if (result.success) return { ok: true, config: result.data };
  return {
    ok: false,
    issues: result.error.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

/** Tot ce trimite în afara configurației: de verificat că aparține magazinului. */
export function collectReferences(config) {
  const productIds = new Set();
  const collectionIds = new Set();
  const storeCategoryIds = new Set();
  const images = new Set([config.branding.logoUrl, config.seo.imageUrl]);
  for (const { settings } of config.sections) {
    settings.productIds?.forEach((id) => productIds.add(id));
    settings.collectionIds?.forEach((id) => collectionIds.add(id));
    images.add(settings.imageUrl);
  }
  config.seo.products?.forEach((p) => productIds.add(p.productId));
  for (const { target: t } of flattenNavigation(config.navigation)) {
    if (t.type === "collection") collectionIds.add(t.ref);
    if (t.type === "storeCategory") storeCategoryIds.add(t.ref);
  }
  images.delete(null);
  images.delete(undefined);
  return { productIds: [...productIds], collectionIds: [...collectionIds], storeCategoryIds: [...storeCategoryIds], images: [...images] };
}
