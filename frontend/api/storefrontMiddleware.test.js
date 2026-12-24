// Middleware-ul domeniilor de magazin (frontend/middleware.js + api/_lib/storefrontPage.js), fără rețea.
// Verifică: Artfest neatins, validarea hostului, izolarea între magazine (inclusiv cache), codurile HTTP.
import test from "node:test";
import assert from "node:assert/strict";
import { classifyRequest, createStorefrontHandler, isPlatformHost, normalizeHost } from "./_lib/storefrontPage.js";

const SHELL = '<html><head><title>Artfest</title><meta name="robots" content="index, follow"></head><body><div id="root"></div></body></html>';
const req = (url, { host, method = "GET" } = {}) => new Request(url, { method, headers: { host: host || new URL(url).host } });

/** Backend simulat: fiecare host are DOAR datele lui; numărăm apelurile. */
function fakeBackend(stores) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    calls.push(u.pathname + u.search);
    if (u.pathname === "/index.html") return new Response(SHELL, { status: 200 });
    const host = u.searchParams.get("host");
    const store = stores[host];
    if (u.pathname === "/api/storefront/seo") {
      if (!store) return Response.json({ ok: true, seo: { status: 404, robots: "noindex, nofollow", title: "Magazin indisponibil" } });
      if (store.state === "suspended") return Response.json({ ok: true, seo: { status: 503, robots: "noindex, nofollow", title: "Magazin temporar indisponibil" } });
      return Response.json({ ok: true, seo: { status: 200, robots: "index, follow", title: `${store.name} · ${u.searchParams.get("path")}`, canonical: `https://${host}${u.searchParams.get("path")}`, openGraph: { title: store.name, url: `https://${host}/` }, jsonLd: [] } });
    }
    if (u.pathname === "/api/storefront/robots.txt") return new Response(store ? `Sitemap: https://${host}/sitemap.xml\n` : "User-agent: *\nDisallow: /\n");
    if (u.pathname === "/api/storefront/sitemap.xml") return store ? new Response(`<urlset><url><loc>https://${host}/</loc></url></urlset>`) : new Response("", { status: 404 });
    throw new Error("neașteptat " + u.pathname);
  };
  return { calls, fetchImpl };
}

const STORES = { "atelier-a.ro": { name: "Atelier A" }, "atelier-b.ro": { name: "Atelier B" }, "pauza.ro": { name: "Pauză", state: "suspended" } };

test("Artfest și orice adresă a platformei: neatinse, zero cereri spre backend", async () => {
  const b = fakeBackend(STORES);
  const handle = createStorefrontHandler({ backendOrigin: "https://backend.test", fetchImpl: b.fetchImpl });
  for (const host of ["artfest.ro", "www.artfest.ro", "WWW.ARTFEST.RO.", "artfest-git-x.vercel.app", "localhost:5173", "127.0.0.1", "beta.artfest.ro"]) {
    assert.equal(await handle(req(`https://${normalizeHost(host) || "x"}/produs/1`, { host }), { platformHosts: ["beta.artfest.ro"] }), null, host);
  }
  assert.equal(b.calls.length, 0);
  assert.ok(isPlatformHost("x.localhost") && !isPlatformHost("atelier-a.ro"));
  // metode care nu sunt citiri (ex. POST /api - oricum în afara matcherului): neatinse
  assert.equal(classifyRequest({ host: "atelier-a.ro", pathname: "/", method: "POST" }).kind, "pass");
});

test("host invalid: 404 direct, fără backend", async () => {
  const b = fakeBackend(STORES);
  const handle = createStorefrontHandler({ backendOrigin: "https://backend.test", fetchImpl: b.fetchImpl });
  for (const host of ["evil_host.ro", "a..ro", "-x.ro", "x.r0"]) {
    assert.equal(classifyRequest({ host, pathname: "/" }).kind, "bad_host", host);
  }
  const res = await handle(new Request("https://placeholder.ro/", { headers: { host: "evil_host.ro" } }));
  assert.equal(res.status, 404);
  assert.equal(b.calls.length, 0);
});

test("izolare: fiecare domeniu primește doar metadatele lui, inclusiv din cache; necunoscut => 404 noindex", async () => {
  const b = fakeBackend(STORES);
  const handle = createStorefrontHandler({ backendOrigin: "https://backend.test", fetchImpl: b.fetchImpl });
  const a1 = await handle(req("https://atelier-a.ro/produs/p1"));
  const bRes = await handle(req("https://atelier-b.ro/produs/p1")); // aceeași cale, alt magazin
  const a2 = await handle(req("https://atelier-a.ro/produs/p1")); // din cache
  const [ta, tb, ta2] = await Promise.all([a1.text(), bRes.text(), a2.text()]);
  assert.match(ta, /<title>Atelier A · \/produs\/p1<\/title>/);
  assert.match(tb, /<title>Atelier B · \/produs\/p1<\/title>/);
  assert.doesNotMatch(tb, /Atelier A/);
  assert.equal(ta2, ta);
  assert.equal(b.calls.filter((c) => c.startsWith("/api/storefront/seo")).length, 2, "cache per host + cale");
  assert.match(ta, /rel="canonical" href="https:\/\/atelier-a\.ro\/produs\/p1"/);

  const unknown = await handle(req("https://necunoscut.ro/"));
  assert.deepEqual([unknown.status, unknown.headers.get("x-robots-tag")], [404, "noindex, nofollow"]);
  assert.doesNotMatch(await unknown.text(), /Atelier/);
  // hostul „www.” al unui magazin e alt host: backendul decide (aici necunoscut => 404), nu se moștenește
  assert.equal((await handle(req("https://www.atelier-a.ro/"))).status, 404);
});

test("suspendat => 503 + Retry-After; robots / sitemap per domeniu; backend căzut => pagina se încarcă, sitemap 503", async () => {
  const b = fakeBackend(STORES);
  const handle = createStorefrontHandler({ backendOrigin: "https://backend.test", fetchImpl: b.fetchImpl });
  const s = await handle(req("https://pauza.ro/"));
  assert.deepEqual([s.status, s.headers.get("retry-after")], [503, "3600"]);
  assert.equal(await (await handle(req("https://atelier-b.ro/robots.txt"))).text(), "Sitemap: https://atelier-b.ro/sitemap.xml\n");
  const sm = await handle(req("https://atelier-a.ro/sitemap.xml"));
  assert.deepEqual([sm.status, sm.headers.get("content-type")], [200, "application/xml; charset=utf-8"]);
  assert.doesNotMatch(await sm.text(), /atelier-b/);
  assert.equal((await handle(req("https://necunoscut.ro/sitemap.xml"))).status, 404);

  const down = createStorefrontHandler({
    backendOrigin: "https://backend.test",
    fetchImpl: async (url) => (String(url).endsWith("/index.html") ? new Response(SHELL) : Promise.reject(new Error("down"))),
  });
  const page = await down(req("https://atelier-a.ro/"));
  assert.deepEqual([page.status, await page.text()], [200, SHELL]);
  assert.equal((await down(req("https://atelier-a.ro/sitemap.xml"))).status, 503);
});

test("middleware.js: oprit implicit (continuă neatins), matcher doar pe căile magazinului", async () => {
  delete process.env.STOREFRONT_MIDDLEWARE_ENABLED;
  const { default: middleware, config } = await import("../middleware.js");
  const res = await middleware(req("https://atelier-a.ro/"));
  assert.equal(res.headers.get("x-middleware-next"), "1");
  assert.equal(config.runtime, "nodejs");
  for (const p of config.matcher) assert.ok(p.startsWith("/"), p);
  for (const marketplace of ["/magazin/:slug", "/admin", "/vendor", "/api", "/categorii", "/assets"]) {
    assert.ok(!config.matcher.some((m) => m === marketplace || m.startsWith(`${marketplace}/`)), marketplace);
  }
});

test("previzualizarea Vercel de test: *.vercel.app joacă domeniul de test DOAR cu VERCEL_ENV=preview", async () => {
  const { previewStoreHost } = await import("./_lib/storefrontPage.js");
  const env = { VERCEL_ENV: "preview", STOREFRONT_PREVIEW_STORE_HOST: "atelier-a.ro" };
  assert.equal(previewStoreHost("artfest-git-x.vercel.app", env), "atelier-a.ro");
  assert.equal(previewStoreHost("artfest-git-x.vercel.app", { ...env, VERCEL_ENV: "production" }), null, "producția: niciodată");
  assert.equal(previewStoreHost("www.artfest.ro", env), null, "doar adresele *.vercel.app");
  assert.equal(previewStoreHost("artfest-git-x.vercel.app", { ...env, STOREFRONT_PREVIEW_STORE_HOST: "www.artfest.ro" }), null);

  const b = fakeBackend(STORES);
  const handle = createStorefrontHandler({ backendOrigin: "https://backend.test", fetchImpl: b.fetchImpl });
  const page = await handle(req("https://artfest-git-x.vercel.app/produs/p1"), { env, shellUrl: "https://artfest-git-x.vercel.app/index.html" });
  assert.match(await page.text(), /<title>Atelier A · \/produs\/p1<\/title>/);
  assert.equal(await handle(req("https://artfest-git-x.vercel.app/produs/p1"), { env: { VERCEL_ENV: "production", STOREFRONT_PREVIEW_STORE_HOST: "atelier-a.ro" } }), null);
});

test("adresa Artfest a unui magazin cu domeniu propriu: 301 spre domeniu; ținte nesigure ignorate", async () => {
  const { safeRedirect } = await import("./_lib/storefrontPage.js");
  assert.equal(safeRedirect("https://atelier-a.ro/produse?pagina=2"), "https://atelier-a.ro/produse?pagina=2");
  for (const bad of ["http://atelier-a.ro/", "https://artfest.ro/", "https://u:p@atelier-a.ro/", "https://atelier-a.ro:8443/", "javascript:alert(1)", "", "https://evil_host.ro/"]) {
    assert.equal(safeRedirect(bad), null, bad);
  }
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/index.html") return new Response(SHELL, { status: 200 });
    return Response.json({ ok: true, seo: { status: 301, location: "https://atelier-a.ro/produs/p1", robots: "noindex, follow" } });
  };
  const handle = createStorefrontHandler({ backendOrigin: "https://backend.test", fetchImpl });
  const res = await handle(req("https://atelier.magazine.artfest.ro/produs/p1"));
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), "https://atelier-a.ro/produs/p1");
});
