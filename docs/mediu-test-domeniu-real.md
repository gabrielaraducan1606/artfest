# Mediu de test izolat pentru primul domeniu real (Render DEV + Vercel test)

Analiză 2026-12-21, numai citire. Nimic nu a fost creat sau modificat în Render, Vercel, Neon, Stripe sau DNS.

## 0. Ce am constatat în configurația existentă

| Punct | Constatare | Consecință |
|---|---|---|
| Operațiuni reale de domeniu | `domainsInfraConfig`: cere `DOMAINS_LIVE_ENABLED=true` + `VERCEL_API_TOKEN` + `VERCEL_STORES_PROJECT_ID` **și `NODE_ENV=production`** | Serviciul Render DEV rulează cu `NODE_ENV=production` (pe baza DEV) |
| Mediul „local de test” | `isDeployedServer` = `RENDER` / `VERCEL` setate => pe Render nu e niciodată „local” | Simularea domeniilor, emailurile simulate, publicarea „de test” și checkout-ul automat NU se activează pe Render; totul trebuie setat explicit |
| Publicarea magazinului | Pe server publicat se aplică doar `capabilities.ownStorefront` din plan | **Pe baza DEV, planurile pro / business NU au `ownStorefront`** (verificat: `null`). Local merge doar prin regula „local_test” |
| Rescrieri `vercel.json` | `/api/:path*`, `/sitemap.xml`, `/google-shopping-feed.xml` → `https://artfest.onrender.com` (fix, fără variabile) | Un proiect Vercel de test cu același `vercel.json` ar trimite cererile relative la PRODUCȚIE |
| Apeluri relative | `lib/api.js` folosește `VITE_API_URL`, dar **24 de apeluri** folosesc direct `/api/...` (upload-uri, facturi, mesaje, onboarding, Navbar etc.) | Fără schimbarea rescrierii, acestea ar ajunge la producție, inclusiv scrieri |
| Funcțiile Vercel SEO + middleware | `BACKEND_ORIGIN` (implicit producția) | Setat pe DEV în proiectul de test |
| Emailuri | Simularea e imposibilă pe server publicat | Protecția = fără chei de email (fail closed) |
| Facturi abonament | `SUBSCRIPTION_INVOICING_MODE` implicit `off` pe server publicat; SmartBill doar cu token | Fără token și mod `off` |
| AWB / Sameday | Fără `SAMEDAY_ACTIVE_ENVIRONMENT` nu există niciun cont (fail closed); AWB live doar cu `COURIER_AWB_LIVE_ENABLED` | Ambele nesetate |
| Joburi la pornire | Reminder-e (follow-up, plată card, prețuri, homepage) rulează mereu; restul doar cu flaguri | Fără chei de email nu pleacă nimic; notificările se scriu doar în baza DEV |

## 1. Proiect Vercel de test (un proiect separat, aceeași sursă)

De ce proiect separat și nu doar un Preview:
- domeniul real trebuie atașat unui proiect;
- adaptorul Artfest atașează domeniile în `VERCEL_STORES_PROJECT_ID`, pe deployment-ul de producție al acelui proiect;
- dacă proiectul ar fi cel de producție, domeniul ar servi frontendul de producție.

Nu se dublează niciun cod: același repo, același folder `frontend`.

**Izolarea rescrierilor:** un branch dedicat `mediu-test`, cu UN SINGUR commit în plus față de `main`. Commitul înlocuiește în `frontend/vercel.json` cele 3 destinații `https://artfest.onrender.com` cu adresa serviciului Render DEV. Nu se modifică nimic altceva.
- Branch-ul se actualizează prin rebase pe `main` înaintea fiecărui test.
- `main` și producția nu primesc niciodată acest commit.
- Commitul și push-ul îl fac doar cu aprobarea ta.

Pași în Vercel (tu):
1. Add New → Project → același repository → Root Directory `frontend`, framework Vite. Nume: ex. `artfest-test`.
2. Settings → Git → **Production Branch = `mediu-test`**.
3. Settings → Git → Ignored Build Step, ca push-urile pe `main` să nu construiască aici:
   `if [ "$VERCEL_GIT_COMMIT_REF" = "mediu-test" ]; then exit 1; else exit 0; fi`
4. Settings → Environment Variables, mediul **Production al proiectului de test**:

| Variabilă | Valoare |
|---|---|
| `VITE_API_URL` | `https://<artfest-dev>.onrender.com` |
| `BACKEND_ORIGIN` | `https://<artfest-dev>.onrender.com` |
| `STOREFRONT_MIDDLEWARE_ENABLED` | `1` |
| `VITE_STOREFRONT_HOSTING_ENABLED` | `1` |
| `PLATFORM_HOSTS` / `VITE_PLATFORM_HOSTS` | `artfest-test.vercel.app` (adresa proiectului de test) |
| `VITE_GOOGLE_CLIENT_ID` etc. | doar dacă testezi autentificarea Google (vezi §5) |

Variabile care NU se setează:
- `VITE_STOREFRONT_API_ORIGIN`: cu rescrierea pe DEV, cererile magazinului rămân pe aceeași origine, fără CORS;
- `STOREFRONT_PREVIEW_STORE_HOST`: nu e nevoie, există domeniu real.

5. Deployment Protection: protecția pentru `*.vercel.app` poate rămâne. Domeniul real al magazinului trebuie să fie public, iar Vercel nu aplică protecția pe domeniile custom de producție.
6. Settings → General: copiezi **Project ID** (pentru `VERCEL_STORES_PROJECT_ID`) și Team ID dacă proiectul e într-o echipă.
7. Account / Team Settings → Tokens: token nou, scope limitat la echipa proiectului, expirare scurtă (ex. 30 de zile). Vercel nu permite limitarea la un singur proiect; de aceea expirarea scurtă.

## 2. Serviciul Render DEV

Tu, în Render: New → Web Service → același repo.
- **Root Directory:** `backend`.
- **Runtime:** Node, ca producția.
- **Branch:** `mediu-test` sau `main`; backendul nu are diferențe.
- **Auto-Deploy:** OFF.
- **Build Command:** `npm ci && npx prisma generate`.
- **Start Command:** `node server.js`. **Fără `prisma migrate deploy`**: migrațiile pe DEV le aplici tu, ca până acum.
- **Plan:** Free e suficient pentru test, dar adoarme după inactivitate și prima cerere durează ~1 minut. Starter (~7 USD / lună) rămâne pornit.
- **Health check:** aceeași cale ca producția.

### Variabile (Environment)

**Baza de date: exclusiv Neon DEV**
- `DATABASE_URL`: șirul Neon DEV (endpointul `ep-damp-dust…`, cu `-pooler`, ca local).
- `DIRECT_URL`: Neon DEV **fără** `-pooler`. Vezi memoria despre lock-urile pe pooler.

Codul refuză deja simularea pe baza de producție. Verificarea după pornire, la §6.

**Server**
- `NODE_ENV=production`: necesar pentru operațiunile reale de domeniu.
- `JWT_SECRET`, `UNSUBSCRIBE_SECRET`, `EMAIL_OTP_PEPPER`, `STOREFRONT_ORDER_TOKEN_SECRET`: valori NOI, diferite de producție. Sesiunile nu se amestecă.
- `CORS_ORIGIN=https://artfest-test.vercel.app`.
- `APP_URL`, `FRONTEND_URL`, `APP_ORIGIN`: `https://artfest-test.vercel.app`.
- `API_URL`, `PUBLIC_API_URL`, `API_PUBLIC_URL`, `PUBLIC_API_BASE_URL`: `https://<artfest-dev>.onrender.com`.

**Magazine și domenii**
- `STORE_BUILDER_ENABLED=true`, `STORE_BUILDER_PUBLISH_ENABLED=true`.
- `DOMAINS_LIVE_ENABLED=true`, `VERCEL_API_TOKEN=<token de la §1.7>`, `VERCEL_STORES_PROJECT_ID=<id proiect artfest-test>`, `VERCEL_TEAM_ID=<dacă e cazul>`.
- `STOREFRONT_CHECKOUT_ENABLED=true`, doar dacă vrei comenzi de test pe domeniu.
- `STOREFRONT_SAMEDAY_ENABLED`: nesetat.

**Plăți: doar Stripe TEST**
- `STRIPE_SECRET_KEY=sk_test_…`, aceeași cheie de test ca local. **Niciodată `sk_live_`.**
- `STRIPE_WEBHOOK_SECRET`: doar dacă creezi în Stripe **Test mode** un endpoint `https://<artfest-dev>.onrender.com/api/stripe/webhook` (modificare în Stripe, cu aprobarea ta).
  - Fără endpoint, plățile de test nu se confirmă automat.
  - Pentru primul domeniu nu e nevoie: furnizorul de test are deja abonamentul Pro pe DEV.
- `SUBSCRIPTIONS_TEST_PURCHASE`: nesetat. Cu `NODE_ENV=production`, cumpărarea de abonamente e oricum oprită; testul folosește abonamentele existente pe DEV.

**Emailuri: niciun email real**
- `MAIL_PROVIDER=resend` și **fără `RESEND_API_KEY`**: orice trimitere eșuează sigur („Missing RESEND_API_KEY”), fără să încerce SMTP.
- Fără `SMTP_*`.

**Facturi: nicio factură reală**
- `SUBSCRIPTION_INVOICING_MODE=off`.
- Fără `SMARTBILL_TOKEN`, `SMARTBILL_EMAIL`, `SMARTBILL_COMPANY_VAT_CODE`.
- Fără `INTEGRATION_CREDENTIALS_KEY` și `R2_PRIVATE_BUCKET_NAME`: facturarea externă / Oblio rămâne indisponibilă.

**Curierat: niciun AWB**
- Nesetate: `SAMEDAY_ACTIVE_ENVIRONMENT`, `SAMEDAY_*`, `COURIER_AWB_LIVE_ENABLED`, `COURIER_STATUS_SYNC_ENABLED`, `SAMEDAY_CHECKOUT_ENABLED`, `COD_SETTLEMENT_ENABLED`.

**Joburi**
- Nesetate: `SUBSCRIPTION_MAINTENANCE_ENABLED`, `PLAN_SERVICES_JOBS_ENABLED`, `CARD_PAYMENT_EXPIRY_ENABLED`, `RETURN_NOTICE_JOB_ENABLED`, `SHIPMENT_LEDGER_RECONCILE_ENABLED`, `EXTERNAL_INTEGRATIONS_ENABLED`, `PRODUCT_MODERATION_ASYNC`, `PRODUCT_MODERATION_WORKER`.

**AI: costuri reale**
- `OPENAI_API_KEY`: nesetat (funcțiile AI răspund „indisponibil”), sau o cheie separată cu limită de buget.

**Fișiere**
- `R2_*`: aceleași valori ca backendul DEV local, deci același bucket pe care îl folosesc deja imaginile din baza DEV. Nu cheile de producție, dacă bucket-urile diferă.

**Google**
- `GOOGLE_CLIENT_ID`: doar dacă testezi login cu Google. Atunci adaugi `https://artfest-test.vercel.app` la originile autorizate ale clientului OAuth (modificare în Google Cloud).

## 3. Date necesare pe baza DEV (scriere pe DEV, doar cu aprobarea ta)

- Planurile `pro` și `business` de pe DEV au nevoie de `meta.capabilities.ownStorefront = true`.
  - Fără asta, pe un server publicat magazinul nu se poate publica și nici servi pe domeniu.
  - Local funcționa prin regula „local_test”.
  - E o actualizare de date pe DEV, nu o migrație; nu atinge producția.
- Un furnizor de test cu abonament Pro activ pe DEV (există: 3 conturi), cu site-ul publicat în Store Builder.

## 4. Conectarea domeniului real (fluxul Artfest existent)

1. Domeniul: un domeniu pe care îl deții deja (fluxul „Am deja un domeniu”) sau unul cumpărat separat, cu aprobarea ta.
   - Recomandare: un subdomeniu nu e permis, deci un domeniu dedicat testului (ex. un `.ro` ieftin).
   - Folosește un domeniu fără email activ, ca nicio înregistrare existentă să nu fie în joc.
2. Pe `artfest-test.vercel.app`, ca furnizor Pro: Setări → Marketplace și magazine → **Conectează domeniul** → „Am deja un domeniu”.
3. Ca Admin, pe același mediu: Administrare domenii → **Confirmă domeniul deținut de furnizor** (fără cost) → **Conectează domeniul**.
   - Backendul DEV apelează Vercel API și adaugă domeniul în proiectul `artfest-test`. Doar atât; DNS-ul nu e atins.
4. Pagina domeniului afișează instrucțiunile DNS exacte (nameservere Vercel sau `A @` + `CNAME www`, plus TXT dacă Vercel cere verificare). **Tu** le adaugi la registrar.
5. Admin → **Verifică din nou** până la „Conectat” + SSL activ → **Aprobă publicarea**.
6. Verificare: `node scripts/storefrontPreviewCheck.mjs store --b=https://<domeniu> --host=<domeniu> --product=<id>`, plus o comandă de test cu card Stripe de test (4242…).
7. La final: Admin → **Deconectează** (șterge domeniul din proiectul Vercel de test), apoi elimini înregistrările DNS.

## 5. Izolare: lista de verificat după pornire (numai citire)

- `https://<artfest-dev>.onrender.com/api/...` (Admin → Domenii, starea infrastructurii): `mode: vercel`, `live: true`, `projectConfigured: true`.
- În logurile Render, la pornire: `CORS allowed: https://artfest-test.vercel.app`. Nicio mențiune a domeniului artfest.ro.
- Pe `artfest-test.vercel.app`, DevTools → Network: **nicio** cerere spre `artfest.onrender.com`. Toate merg spre `<artfest-dev>.onrender.com`.
- Datele afișate sunt cele de pe DEV (produsele de test), nu cele din producție.
- `artfest.ro` neschimbat: proiectul de producție nu primește nicio variabilă și niciun commit nou.

## 6. Ordinea recomandată

Fiecare pas cere aprobarea ta:
1. Commitul `mediu-test` (vercel.json → DEV) și push-ul branch-ului.
2. Tu: Render DEV (§2), apoi proiectul Vercel de test (§1).
3. Actualizarea `ownStorefront` pe planurile DEV (§3).
4. Verificările de izolare (§5).
5. Conectarea domeniului (§4).

**Cost estimat:**
- Render: 0–7 USD / lună.
- Vercel: în planul existent. Proiectul suplimentar nu se taxează separat; utilizarea minimă intră în credit.
- Domeniul: doar dacă se cumpără unul nou.
