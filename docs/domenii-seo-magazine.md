# Domenii proprii și SEO pentru magazinele independente (pregătire lansare)

Stare: 2026-12-21, local, necomis. **Fără migrații noi.** Nimic nu e activ în producție. Nu s-a făcut nicio operațiune la RoTLD, Vercel, Render, Cloudflare sau în DNS.

## 1. Ce exista și a fost reutilizat

- **Store Builder:**
  - șabloane, ciornă și versiuni publicate imuabile (`independentStoreService.js`);
  - previzualizare privată, noindex.
- **Domenii:**
  - cereri, achiziție manuală la RoTLD, Admin „Administrare domenii”, costuri, documente, evenimente auditate;
  - adaptorul Vercel real e OPRIT (`DOMAINS_LIVE_ENABLED`); simularea e permisă doar local / pe DEV.
- **DNS:**
  - verificare înainte de conectare (`dnsAssessment.js`);
  - dacă există MX / TXT / site, nameserverele NU se schimbă; se adaugă doar A + CNAME.
- **Publicare:**
  - cele 9 verificări (`publicationChecks`);
  - domeniu -> magazin doar pentru domenii conectate + aprobate + neexpirate (`resolveStoreByHost`);
  - simularea e blocată în producție.
- **Suspendarea la expirarea abonamentului** (după grație): fără ștergere, cu reactivare automată. `marketplaceStatus` nu e atins de nimic din acest flux.
- **Marketplace:** INDEPENDENT_ONLY e exclus din catalog, sitemap și feeduri (`lib/marketplaceVisibility.js`).

## 2. Ce s-a implementat (etapele 1 + 2)

### Middleware și izolare

- **`frontend/middleware.js`** — Vercel Routing Middleware, runtime Node.js, fișier lângă `package.json`, `"type": "module"`.
  - Matcherul conține DOAR căile magazinului (`/`, `/produse`, `/produs/*`, `/categorie/*`, `/colectie/*`, `/despre`, `/contact`, `/cos`, `/finalizare-comanda`, `/comanda/*`, `/robots.txt`, `/sitemap.xml`).
  - Pe `artfest.ro`, `www.artfest.ro`, `*.vercel.app`, localhost și IP-uri răspunde „continuă”, identic cu `next()` din `@vercel/functions` 4.0.6 (`x-middleware-next: 1`, verificat în sursa publicată). Nu face nicio cerere spre backend.
  - Pornește doar cu `STOREFRONT_MIDDLEWARE_ENABLED=1` (implicit oprit).
- **`frontend/api/_lib/storefrontPage.js`** — logica, testabilă fără rețea:
  - hostul e validat strict;
  - robots.txt și sitemap.xml vin per domeniu din backend;
  - paginile sunt shell-ul SPA cu metadatele injectate (titlu, descriere, canonical, Open Graph, JSON-LD) și 404 / 503 reale;
  - cache-ul din memorie are cheia host + cale, deci fără scurgeri între magazine; HTML-ul nu e pus în CDN (`private`);
  - dacă backendul e căzut, pagina se încarcă oricum (fără metadate), iar sitemap-ul dă 503.
- Backend: `GET /api/storefront/seo | sitemap.xml | robots.txt` (`services/storefront/storefrontSeo.js`). Răspund doar pentru versiunea publicată; orice alt host e neindexabil.

### SEO

- Canonical separat pe fiecare canal: domeniul propriu către el însuși. Marketplace-ul e neatins.
- Furnizorul poate completa opțional:
  - titlul și descrierea paginii principale;
  - **titlul și descrierea fiecărui produs doar pentru domeniul propriu** (`config.seo.products`, max. 300, publicate odată cu versiunea; apartenența produselor e verificată de server).
- Fallback: datele magazinului sau ale produsului. Indexarea produselor din marketplace nu se modifică.

### Downgrade

- Limita planului se aplică la afișare (Pro 1, Business 3).
- **Furnizorul alege** ce magazin rămâne public: butonul „Păstrează acest magazin activ” apare doar când planul a scăzut.
  - Alegerea e un eveniment auditat (`VendorDomainEvent`, acțiunea `vendor_keep_active`), deci fără migrație. Cea mai recentă alegere primează.
  - Fără alegere rămâne primul aprobat.
  - Celelalte sunt suspendate, fără pierderi de date, și revin automat pe Business.

### „Am deja un domeniu”

- Opțiunea e activă în Store Builder. Formularul se completează în panou („Magazin independent și domeniu”), doar pe Pro / Business.
- Furnizorul trimite doar o solicitare (`source = vendor_existing`, coloană existentă):
  - orice extensie (ex. `.com`, `.com.ro`), fără subdomenii;
  - aceeași limită de locuri;
  - solicitarea inclusă încă neconfigurată se refolosește.
- În Admin, „Confirmă domeniul deținut de furnizor”:
  - fără cost (0 / 0) și fără factură RoTLD;
  - registrar „Deținut de furnizor”;
  - DNS implicit „înregistrări la furnizorul DNS actual”, deci MX / TXT rămân neatinse;
  - **reînnoirea NU e inclusă**: rămâne a furnizorului, Artfest nu plătește nimic.
- Nimic automat în DNS, nicio achiziție.

### Starea domeniilor pentru furnizor (doar citire)

Conectare, SSL, expirare, eroare, ce mai lipsește, instrucțiunile DNS individuale și înregistrările de păstrat.

## 3. Strategia SEO marketplace <-> domeniu propriu

- **Fiecare canal are canonical către el însuși.** Nimic automat spre Artfest, nicio dezindexare a marketplace-ului.
- **Diferențierea:** textele SEO opționale pe domeniul propriu (pagina principală + produse).
- **JSON-LD:** prețul canalului (pe domeniu: `applyOwnStorePricing`, fără promoțiile Artfest) și disponibilitatea reală.
- **INDEPENDENT_ONLY:** doar în sitemap-ul propriu, niciodată în cel Artfest.

## 4. Costuri Vercel (prețuri citite 2026-12-21, docs oficiale)

### Limite și prețuri

- **Limite domenii pe proiect:**
  - Hobby: 50;
  - Pro: „nelimitat”, cu limită orientativă de 100.000 / proiect.
  - Hobby nu e potrivit pentru o platformă comercială. Termenii (ToS fair use) nu au fost citiți integral: de confirmat; recomandarea e oricum Pro.
- **Pro:** 20 USD / lună, cu 1 loc de deployment și 20 USD credit de utilizare inclus; locuri suplimentare 20 USD.
- **Certificate HTTPS:** incluse. Nu există taxă per domeniu atașat.
- **Tarife on-demand Pro (cel mai mic preț, regiune SUA; Europa e mai scumpă):**
  - Active CPU: 0,128 USD / oră;
  - Provisioned Memory: 0,0106 USD / GB-oră;
  - invocări: 0,60 USD / 1M;
  - Fast Data Transfer: 0,15–0,35 USD / GB;
  - CDN requests: 2,00–3,20 USD / 1M;
  - Fast Origin Transfer: 0,06–0,43 USD / GB.
- **Middleware-ul** nu are contor separat: se facturează ca Fluid compute (CPU activ + memorie + invocări).
- **Domeniile .ro** (RoTLD, verificat 2026-12-08): 12 EUR + TVA / an. Domeniul inclus se plătește conform regulilor existente; domeniile existente ale furnizorilor nu costă nimic pe Artfest.

### Estimare lunară

Ipoteze, de recalibrat după primele luni:
- 2.000 de afișări de pagină / magazin / lună;
- ~1 MB transfer / afișare (bundle-ul aplicației, imaginile servite din R2 nu intră);
- ~25 cereri CDN / afișare;
- 10 ms CPU activ și ~0,3 s pe invocare, cu 2 GB memorie (limită superioară: Fluid compute împarte instanța între cereri);
- fără cantități incluse, în afara creditului de 20 USD.

| Magazine | Afișări / lună | Invocări + CPU + memorie | Transfer (GB) | Cereri CDN | Total utilizare (USD) | Cost estimat (USD / lună) |
|---|---|---|---|---|---|---|
| 15 | 30.000 | ~0,1 | 30 (~4,5) | 0,75M (~1,5) | ~6 | 20 (în credit) |
| 50 | 100.000 | ~0,3 | 100 (~15) | 2,5M (~5) | ~20 | ~20 |
| 100 | 200.000 | ~0,5 | 200 (~30) | 5M (~10) | ~41 | ~41 |
| 500 | 1.000.000 | ~2,7 | 1.000 (~150) | 25M (~50) | ~203 | ~203 |
| 1.000 | 2.000.000 | ~5,4 | 2.000 (~300) | 50M (~100) | ~405 | ~405 |

- Costul e dominat de **transfer și cereri CDN**, nu de middleware.
- La 10.000 de afișări / magazin, valorile cresc de ~5 ori.
- **Optimizarea principală:** un bundle separat, mai mic, pentru magazine. Azi magazinul încarcă shell-ul aplicației Artfest, iar aplicația magazinului e încărcată separat (lazy).

### Alte costuri posibile

- **Marketplace-ul:** cererile HTML de pe artfest.ro pe căile `/` și `/produs/*` trec și ele prin middleware, care răspunde imediat „continuă”: ~1 invocare + câteva ms CPU / afișare.
- **Backend-ul Render:** fiecare afișare de pagină pe domeniu face o cerere `/api/storefront/seo` (cache 60 s per host + cale în middleware), plus cererile obișnuite ale aplicației. Planul Render trebuie dimensionat după trafic.
- **Regiunea:** prețurile din Europa (Frankfurt) sunt mai mari decât în SUA (până la ~1,7x la CPU).

## 5. Setările exacte pentru primul domeniu real (NEFĂCUTE, necesită aprobare)

1. **Vercel:**
   - proiectul frontend existent pe planul Pro;
   - `VERCEL_TEAM_ID` dacă proiectul e într-o echipă;
   - variabile de mediu ale proiectului: `STOREFRONT_MIDDLEWARE_ENABLED=1`, `VITE_STOREFRONT_HOSTING_ENABLED=1`, `BACKEND_ORIGIN=https://artfest.onrender.com` (sau URL-ul real), opțional `PLATFORM_HOSTS` / `VITE_PLATFORM_HOSTS`;
   - recomandat: `npm i @vercel/functions` și înlocuirea antetului cu `next()` oficial. Echivalent azi, dar e API-ul documentat.
2. **Render (backend):**
   - `DOMAINS_LIVE_ENABLED=true`, `VERCEL_API_TOKEN` (token cu acces doar la proiect), `VERCEL_STORES_PROJECT_ID` (id-ul proiectului frontend);
   - `STORE_BUILDER_ENABLED=true`, `STORE_BUILDER_PUBLISH_ENABLED=true`;
   - CORS / origine pentru domenii, conform `lib/storefrontOrigin.js`.
3. **Planuri:** `capabilities.ownStorefront` pe Pro / Business în producție, adică o versiune nouă de termeni, cu acord juridic.
4. **Producție:** migrațiile existente, deja aplicate pe DEV (domenii, Store Builder, categorii, separare marketplace, plan services). În această etapă nu e nicio migrație nouă.
5. **DNS al domeniului de test** (furnizorul sau Adminul, după instrucțiunile din pagină):
   - domeniu „curat”: nameserverele Vercel;
   - altfel: `A @` + `CNAME www` + TXT-ul de verificare cerut de Vercel; MX / TXT rămân neatinse.

## 6. Checklist primul magazin real

1. Previzualizare Vercel (deployment de test) cu middleware-ul activ:
   - artfest.ro arată identic (pagina principală, produs, magazin, admin);
   - antetele răspunsurilor de pe artfest.ro nu se schimbă.
2. Furnizor Pro plătit, versiune publicată, domeniu (nou sau „Am deja un domeniu”) confirmat în Admin. Titularul e verificat.
3. „Conectează domeniul”: alegerea metodei DNS, apoi instrucțiunile din pagină, apoi „Verifică din nou” până la conectat + SSL. Apoi „Aprobă publicarea”.
4. Verificări pe domeniu:
   - `/` afișează magazinul;
   - sursa paginii conține titlul, canonical-ul pe domeniu, Open Graph și JSON-LD;
   - `/robots.txt` și `/sitemap.xml` sunt ale magazinului;
   - un produs inexistent dă 404; `/cos` are noindex;
   - `www`;
   - Rich Results Test și Facebook Sharing Debugger;
   - checkout de test.
5. Suspendare / reactivare (abonament de test), downgrade, „Păstrează acest magazin activ”.
6. Google Search Console: TXT-ul furnizorului, apoi trimiterea sitemap-ului.

## 7. Teste (2026-12-21)

- **Backend:**
  - `storefrontSeo.test.js` 8/8;
  - `domainRules`, `configSchema`, `dnsAssessment`, `domainProviders`, `adminDomainsRoutes`, `planServices.routes`, `publishRight`, `vendorStoreBuilder.routes`: verzi.
- **PostgreSQL temporar — `storefrontDomains.pg.test.js` 4/4:**
  - necunoscut / neaprobat / expirat;
  - izolare, inclusiv robots;
  - suspendare + reactivare;
  - downgrade cu alegere;
  - „Am deja un domeniu”.
- **Frontend:** middleware 5/5; storefrontPaths, storeBuilderLogic, adminDomainsView, planServicesView: verzi.
- **Eșecuri preexistente, demonstrate:**
  - `sitemap.test.js` (4): lanțul de importuri al testului (8 fișiere) nu conține niciun fișier modificat în această etapă. Cauza e în `collectionProducts.js` / `sitemap.js`, modificate de altă sesiune.
  - `domains.pg.test.js` (2): pe o copie a codului FĂRĂ modificările mele de servire, rezultatul e identic (12/14).
    - testul 2 cere indexul parțial „un domeniu activ pe magazin”, absent din baza temporară;
    - testul 4 are o așteptare veche (`config` fără `navigation`, adăugat într-o etapă Storefront anterioară).
- **Verificare vizuală:** NEFĂCUTĂ. 0,5 GB RAM liber din 5,9 GB; deschiderea unui browser ar fi suprasolicitat calculatorul.

## 8. Previzualizare Vercel de test, izolată de producție (pregătită 2026-12-21, NEDEPLOYATĂ)

### Ce am constatat

1. **Un Preview obișnuit NU e izolat azi.**
   - `vercel.json` rescrie `/api/*`, `/sitemap.xml` etc. spre `https://artfest.onrender.com`, adică producția, inclusiv pe previzualizări.
   - Aplicația marketplace folosește `VITE_API_URL` dacă e setată la build. Magazinul folosea mereu adrese relative, deci mergea tot spre producție.
2. **Nu există un backend DEV public.** Backendul DEV rulează doar local (`localhost:5000`, baza Neon DEV), iar Vercel nu poate ajunge la localhost.
3. **Domeniul simulat `atelier-a-test.ro` se rezolvă doar pe un backend local.**
   - `simulationAllowed` refuză simularea pe orice server publicat (Render / Vercel) și pe orice bază necunoscută.
   - Un backend DEV pe Render nu ar putea servi domeniul simulat.
   - Singura cale fără domeniu real: **backendul DEV local expus temporar printr-un tunel HTTPS**. Asta cere aprobarea userului: expune temporar calculatorul local.

### Ce am pregătit în cod (doar Preview; producția nu e afectată)

- `VITE_STOREFRONT_API_ORIGIN` (build): API-ul magazinului merge direct la backendul DEV. Gol = adrese relative, ca până acum.
- `STOREFRONT_PREVIEW_STORE_HOST` (middleware) + `VITE_STOREFRONT_PREVIEW_STORE_HOST` (aplicație):
  - adresa `*.vercel.app` a Preview-ului se comportă ca domeniul de test;
  - **merge doar dacă `VERCEL_ENV=preview`** (variabilă setată de Vercel), respectiv `VITE_VERCEL_ENV=preview`;
  - în producție e ignorată (test inclus).
- `frontend/scripts/storefrontPreviewCheck.mjs`: verificări numai citire, în două moduri.
  - `marketplace`: compară același Preview cu și fără middleware; statusul, antetele și `<head>` trebuie să fie identice.
  - `store`: verifică SEO, robots, sitemap, canonical, Open Graph, JSON-LD, 404, noindex și izolarea (un produs al altui magazin dă 404).

### Ce se prerandează (răspuns la întrebarea „doar metadatele?”)

- **Da, doar `<head>`:** titlu, descriere, canonical, Open Graph, JSON-LD și codul HTTP.
  - JSON-LD conține datele esențiale ale produsului: nume, descriere, preț, monedă, disponibilitate, imagini, brand.
  - `robots.txt` și `sitemap.xml` sunt complete fără JavaScript.
- **Corpul paginii** (textul produsului, lista de produse, categoriile, linkurile interne) e randat de React în browser. Fără JavaScript, crawlerul vede doar `<div id="root">` + `<noscript>`.
  - **Google** randează JavaScript (a doua etapă de indexare, cu întârziere), deci vede conținutul.
  - **Rețelele sociale** (Facebook, WhatsApp, LinkedIn) citesc doar `<head>`, care e complet.
  - **Bing și alte motoare** randează parțial, deci depind de JSON-LD și sitemap.
- SSR sau prerandarea corpului NU fac parte din această etapă (decizie separată).

### Variante de backend pentru Preview (decizia userului)

| Variantă | Izolare | Domeniu simulat | Ce cere |
|---|---|---|---|
| A. Backend DEV local + tunel HTTPS temporar (ex. `cloudflared tunnel --url http://localhost:5000`, „quick tunnel” fără cont și fără setări Cloudflare; sau ngrok) | completă (baza Neon DEV) | da | userul pornește tunelul; adresa se schimbă la fiecare pornire |
| B. Serviciu Render separat „artfest-dev” pe baza DEV | completă | **nu** (simularea e refuzată pe Render) | modificare Render (interzisă acum) + un domeniu real de test |
| C. Doar verificarea marketplace (fără magazin) | Preview-ul tot pe producție, numai citire | nu | nimic; verifică doar că middleware-ul nu schimbă artfest.ro |

### Pașii userului în Vercel (Varianta A recomandată, plus C pentru marketplace)

Nimic din acestea nu atinge Production: toate variabilele se setează **doar** pentru mediul *Preview* și, ideal, doar pentru branch-ul de test (Vercel permite variabile Preview per branch).

1. Local:
   - backendul DEV pornit (`localhost:5000`);
   - în `backend/.env` (DEV), în `CORS_ORIGIN`, adaugă adresa Preview: `https://<proiect>-git-<branch>-<echipa>.vercel.app`;
   - pornește tunelul și notează adresa `https://xxxx.trycloudflare.com`.
2. Vercel → Project → Settings → Environment Variables → *Preview* → branch `storefront-preview-test`:
   - `STOREFRONT_MIDDLEWARE_ENABLED=1`;
   - `BACKEND_ORIGIN=https://xxxx.trycloudflare.com`;
   - `STOREFRONT_PREVIEW_STORE_HOST=atelier-a-test.ro`;
   - `VITE_STOREFRONT_HOSTING_ENABLED=1`;
   - `VITE_STOREFRONT_PREVIEW_STORE_HOST=atelier-a-test.ro`;
   - `VITE_STOREFRONT_API_ORIGIN=https://xxxx.trycloudflare.com`;
   - `VITE_API_URL=https://xxxx.trycloudflare.com`, ca marketplace-ul Preview să nu citească producția;
   - `VITE_VERCEL_ENV`: Vercel îl expune automat dacă „Automatically expose System Environment Variables” e bifat; altfel `VITE_VERCEL_ENV=preview` manual, doar pe Preview.
3. Deployment Protection rămâne activă (Vercel Authentication). Pentru scriptul de verificare: Settings → Deployment Protection → „Protection Bypass for Automation” → tokenul în `VERCEL_BYPASS` (local, nu în repo).
4. Deployment-ul: push pe un branch separat (NU main; cere aprobarea userului, conform regulilor Git) sau `vercel deploy` (CLI, fără `--prod`), care creează doar un Preview.
5. Al doilea Preview (C), cu `STOREFRONT_MIDDLEWARE_ENABLED` nesetat, pentru comparație. Sau același deployment cu „Redeploy” după schimbarea variabilei.
6. Verificări:
   - `node scripts/storefrontPreviewCheck.mjs marketplace --a=<A> --c=<C> --paths=/,/produs/<id>,/magazin/<slug>,/cos,/robots.txt,/sitemap.xml`;
   - `node scripts/storefrontPreviewCheck.mjs store --b=<A> --host=atelier-a-test.ro --product=<id> --foreign-product=<id alt magazin>`;
   - manual: Facebook Sharing Debugger / Rich Results Test NU pot fi folosite (Preview protejat); se verifică sursa paginii.
7. După test: oprește tunelul, șterge variabilele Preview sau branch-ul de test, scoate adresa Preview din `CORS_ORIGIN`.

### Evidența testelor roșii preexistente (de reverificat înainte de lansare)

| Fișier | Teste roșii | Cauză | Proprietar |
|---|---|---|---|
| `backend/src/routes/sitemap.test.js` | 4 (colecții în sitemap) | `sitemap.js` / `collectionProducts.js` modificate de altă sesiune; lanțul de importuri nu atinge fișierele domeniilor | altă sesiune |
| `backend/src/services/domains/domains.pg.test.js` test 2 („unicitate și eligibilitate…”) | 1 | indexul parțial „un domeniu activ / magazin” lipsește din baza PG temporară (de verificat pe baza DEV / migrație) | altă sesiune |
| `backend/src/services/domains/domains.pg.test.js` test 4 („publicare: … izolare între magazine…”) | 1 | așteptare veche `config: {title}`; `resolveStoreByHost` returnează acum și `navigation: []` (etapa Storefront anterioară) | altă sesiune |

Total: **6**. Demonstrat 2026-12-21: identice fără modificările acestei etape.

**Înainte de lansare:**
- sitemap: reparat de sesiunea care deține colecțiile;
- test 2: rulat pe o bază cu toate migrațiile;
- test 4: așteptarea actualizată, cu acordul proprietarului.
