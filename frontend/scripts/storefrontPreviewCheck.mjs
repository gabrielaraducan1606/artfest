// frontend/scripts/storefrontPreviewCheck.mjs
//
// Verificarea previzualizărilor Vercel de test pentru domeniile magazinelor (docs/domenii-seo-magazine.md §8).
// DOAR citește pagini (GET); nu modifică nimic. Rulează din folderul frontend:
//
// 1) Marketplace neschimbat: compară aceeași cale pe două deployment-uri Preview, cu middleware activ (A)
//    și cu middleware oprit (C). Statusul, antetele relevante și <head> trebuie să fie identice.
//    node scripts/storefrontPreviewCheck.mjs marketplace --a=<URL A> --c=<URL C> --paths=/,/produs/<id>,/magazin/<slug>,/cos
//
// 2) Magazinul de test pe Preview (B, cu STOREFRONT_PREVIEW_STORE_HOST): SEO, sitemap, robots, canonical,
//    Open Graph, 404, noindex, izolare.
//    node scripts/storefrontPreviewCheck.mjs store --b=<URL B> --host=atelier-a-test.ro --product=<id produs al magazinului> [--foreign-product=<id produs al ALTUI magazin>]
//
// Previzualizările protejate (Vercel Authentication): VERCEL_BYPASS=<token „Protection Bypass for Automation”>.

const args = Object.fromEntries(
  process.argv.slice(3).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.join("=")];
  })
);
const mode = process.argv[2];
const headers = process.env.VERCEL_BYPASS ? { "x-vercel-protection-bypass": process.env.VERCEL_BYPASS, "x-vercel-set-bypass-cookie": "false" } : {};
let failures = 0;
const ok = (cond, label, detail = "") => {
  if (!cond) failures += 1;
  console.log(`${cond ? "OK  " : "FAIL"} ${label}${!cond && detail ? `\n     ${detail}` : ""}`);
};

async function get(base, path) {
  const res = await fetch(new URL(path, base), { headers, redirect: "manual" });
  const body = await res.text();
  return { status: res.status, headers: res.headers, body };
}
const headOf = (html) => (html.match(/<head[\s\S]*?<\/head>/i)?.[0] || "").replace(/\s+/g, " ");
const tag = (html, re) => html.match(re)?.[1] ?? null;
const meta = (html, attr, key) => tag(html, new RegExp(`<meta[^>]*${attr}="${key}"[^>]*content="([^"]*)"`, "i"));
const canonical = (html) => tag(html, /<link[^>]*rel="canonical"[^>]*href="([^"]*)"/i);
const VOLATILE = new Set(["date", "age", "x-vercel-id", "x-vercel-cache", "server-timing", "etag", "set-cookie", "report-to", "nel", "strict-transport-security", "content-length"]);
const stableHeaders = (h) => Object.fromEntries([...h.entries()].filter(([k]) => !VOLATILE.has(k)).sort());

async function marketplace() {
  const paths = String(args.paths || "/").split(",").filter(Boolean);
  for (const p of paths) {
    const [a, c] = await Promise.all([get(args.a, p), get(args.c, p)]);
    ok(a.status === c.status, `${p}: status identic (${a.status} / ${c.status})`);
    ok(JSON.stringify(stableHeaders(a.headers)) === JSON.stringify(stableHeaders(c.headers)), `${p}: antete identice`, JSON.stringify({ a: stableHeaders(a.headers), c: stableHeaders(c.headers) }));
    ok(headOf(a.body) === headOf(c.body), `${p}: <head> identic (titlu, canonical, Open Graph, JSON-LD)`);
    ok(!a.headers.get("x-middleware-rewrite"), `${p}: fără rescriere de middleware`);
  }
}

async function store() {
  const host = args.host;
  const base = args.b;
  const robots = await get(base, "/robots.txt");
  ok(robots.status === 200 && robots.body.includes(`Sitemap: https://${host}/sitemap.xml`), "robots.txt al magazinului (nu al Artfest)", robots.body.slice(0, 200));
  ok(!robots.body.includes("www.artfest.ro"), "robots.txt fără sitemap-ul Artfest");
  const sm = await get(base, "/sitemap.xml");
  const locs = [...sm.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  ok(sm.status === 200 && locs.length > 0, `sitemap.xml: ${locs.length} adrese`);
  ok(locs.every((l) => l.startsWith(`https://${host}/`)), "sitemap: doar adresele acestui domeniu", locs.find((l) => !l.startsWith(`https://${host}/`)));
  ok(!/\/(cos|comanda|finalizare-comanda)/.test(sm.body), "sitemap: fără coș / comenzi");

  const home = await get(base, "/");
  ok(home.status === 200, `pagina principală: ${home.status}`);
  ok(canonical(home.body) === `https://${host}/`, `canonical pagina principală = https://${host}/`, canonical(home.body));
  ok(Boolean(meta(home.body, "property", "og:title")), "Open Graph: og:title");
  ok(/application\/ld\+json/.test(home.body), "JSON-LD pe pagina principală (Organization / WebSite)");
  ok(!/<title>\s*Artfest – Produse handmade/.test(home.body), "titlul nu mai e cel generic Artfest");

  if (args.product) {
    const p = await get(base, `/produs/${args.product}`);
    ok(p.status === 200, `produs: ${p.status}`);
    ok(canonical(p.body) === `https://${host}/produs/${args.product}`, "canonical produs pe domeniul magazinului", canonical(p.body));
    ok(/"@type":"Product"/.test(p.body) && /"priceCurrency":"RON"/.test(p.body), "JSON-LD Product cu preț în RON");
    ok(meta(p.body, "property", "og:type") !== null, "Open Graph pe produs");
  }
  if (args["foreign-product"]) {
    const f = await get(base, `/produs/${args["foreign-product"]}`);
    ok(f.status === 404, `produsul altui magazin: 404 (${f.status})`);
  }
  const missing = await get(base, "/produs/nu-exista-xyz");
  ok(missing.status === 404 && /noindex/.test(missing.headers.get("x-robots-tag") || ""), `produs inexistent: 404 + noindex (${missing.status})`);
  const cart = await get(base, "/cos");
  ok(/noindex/.test(meta(cart.body, "name", "robots") || ""), "coșul: noindex");
  console.log(`\nAntet X-Robots-Tag pe Preview (Vercel îl adaugă singur pe previzualizări): ${home.headers.get("x-robots-tag") || "-"}`);
  console.log(`Fără JavaScript, corpul paginii conține doar: ${(home.body.match(/<body[\s\S]*?<\/body>/i)?.[0] || "").replace(/<script[\s\S]*?<\/script>/g, "").replace(/\s+/g, " ").slice(0, 160)}`);
}

if (mode === "marketplace") await marketplace();
else if (mode === "store") await store();
else {
  console.log("Folosire: node scripts/storefrontPreviewCheck.mjs marketplace|store --...");
  process.exit(2);
}
console.log(failures ? `\n${failures} verificări au eșuat.` : "\nToate verificările au trecut.");
process.exit(failures ? 1 : 0);
