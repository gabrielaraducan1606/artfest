# Raport de publicare — 24.12.2026 (PROIECT, neaprobat)

Nimic din acest document nu a fost executat: fără migrații, fără deploy, fără modificări în producție.

## 1. Fișiere incluse
- 759 de intrări în `git status` (243 modificate, 514 noi, 2 șterse — `PaymentTab.jsx` + CSS, eliminate la „date facturare: sursă unică”).
- Exclus: doar `frontend/nul.css` (accidental, nefolosit). `docs/` și proiectele juridice (marcate „PROIECT NEPUBLICAT”) rămân incluse.
- `frontend/.vercelignore` exclude testele din `frontend/api/` din deploymentul Vercel; testele rămân în GitHub.
- `invite_resp.json` (0 octeți, nefolosit): eliminare propusă într-un commit separat — așteaptă aprobare.

## 2. Migrații (30, toate noi față de HEAD)
```
20261205120000_creator_offer_moderation            20261213180000_artfest_fair_public_catalog
20261207120000_creator_collaborations              20261213200000_artfest_fair_catalog_ai_suggestions
20261207130000_creator_collab_emails_issues        20261214120000_artfest_fair_catalog_ai_switch
20261207140000_shipment_commission_snapshot        20261214130000_artfest_fair_catalog_item_presentation
20261207150000_customer_vendor_attribution         20261215120000_artfest_fair_catalog_promo_approval_accessories
20261208120000_subscription_offer_and_invoicing    20261216120000_store_categories
20261208180000_independent_store                   20261217120000_vendor_billing_county_city
20261209120000_vendor_onboarding_choice            20261217130000_order_sales_channel
20261210120000_ai_usage_stats_and_config           20261217140000_marketplace_participation
20261210180000_vendor_domain_meetings              20261219140000_order_financial_operations
20261211120000_ai_credit_wallet                    20261221120000_vendor_cost_ledger
20261212120000_ai_credit_bonus_packs               20261221140000_cod_settlement_ledger
20261212180000_vendor_domains                      20261221160000_vendor_invoicing_settings
20261213120000_marketplace_eligibility             20261222120000_ai_credit_purchases
                                                   20261222140000_storefront_customer_accounts
                                                   20261224120000_store_activity_domain
```
Comenzi (din `backend/`, cu hostul DIRECT Neon, NU `-pooler`; valorile nu se afișează):
```
npx prisma migrate status        # înainte: lista în așteptare trebuie să fie exact cele de mai sus (+ eventuale din HEAD neaplicate)
npx prisma migrate deploy
npx prisma migrate status        # după: „Database schema is up to date”
```
Înainte: snapshot / branch Neon al producției. Migrațiile se aplică ÎNAINTEA codului nou.

## 3. Variabile
Render (backend) — nicio variabilă nouă obligatorie. Rămân NESETATE (= oprit): ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED, COMMISSION_CREDIT_CARRY_ENABLED, COD_SETTLEMENT_ENABLED, REFUND_COVER_VENDOR_SHORTFALL, TRANSFER_RELEASE_POLICY_ENABLED, VENDOR_COST_RECOVERY_ENABLED, VENDOR_COST_TRACKING_ENABLED, OWN_ATTRIBUTION_ENABLED, SUBSCRIPTION_INVOICING_MODE, SUBSCRIPTION_MAINTENANCE_ENABLED, PLAN_SERVICES_JOBS_ENABLED, AI_CREDIT_DEBIT, AI_CREDIT_PURCHASE_ENABLED, AI_CREDIT_INVOICING_MODE, AI_CREDITS_MODE, STORE_BUILDER_ENABLED, STORE_BUILDER_PUBLISH_ENABLED, DOMAINS_LIVE_ENABLED, AI_PRODUCT_IMAGE_EDITOR_ENABLED, PRODUCT_MODERATION_ASYNC, SUBSCRIPTIONS_TEST_PURCHASE, COURIER_AWB_LIVE_ENABLED.
Valori implicite de știut: CARD_PAYMENT_EXPIRY_DRY_RUN nesetat = dry-run; AI_ASSISTANT_LIMIT_MODE nesetat = observe; PRODUCT_CREATE_IDEMPOTENCY nesetat = ACTIV (necesită tabela din HEAD — confirmată de `migrate status`); STOREFRONT_CHECKOUT / CUSTOMER_ACCOUNTS doar local. Opționale: SUBSCRIPTION_ADMIN_NOTIFY_EMAIL, FAIR_RESERVATION_NOTIFY_EMAIL, PUBLISH_AI_CHECK_CACHE_MINUTES (implicit 30).
Vercel (frontend, Root Directory `frontend` — de confirmat): STOREFRONT_MIDDLEWARE_ENABLED și VITE_STOREFRONT_HOSTING_ENABLED NESETATE; VITE_PLATFORM_HOSTS opțional; VITE_STOREFRONT_PREVIEW_STORE_HOST doar pentru Preview.
Politica de comision: rămâne „2026-12” în producție; `scripts/commissionPolicyActivation.mjs` NU se rulează.

## 4. Limite de produse
- Regula: `backend/src/services/productLimits.js`; toate căile de creare; Basic 50, Pro 150, Business nelimitat; derogarea individuală are prioritate.
- După deploy limitele NU sunt active (SubscriptionPlan.maxProducts = null). Activarea: `backend/scripts/productLimitsActivation.sql` — secțiunea 1 (raport, doar citire), informarea furnizorilor afectați, apoi secțiunea 2 (UPDATE în tranzacție). Revenire: secțiunea 3.
- Planurile vechi (pro_legacy_*, business_legacy_*, premium) rămân nelimitate (decizie 24.12): scriptul modifică doar basic și pro, iar drepturile furnizorilor existenți nu se schimbă.
- `config/subscriptionPlans.js` păstrează maxProducts = null: `npm run seed:subscription-plans` sincronizează maxProducts, deci NU poate activa limitele. Activarea vine exclusiv din script, care nu este o migrație Prisma (stă în `backend/scripts/`, nu în `prisma/migrations/`). Atenție: un seed rulat DUPĂ activare ar readuce null — seed-ul se rulează doar cu acord.

## 5. Funcționalități care rămân oprite
Politica de comision 2027-03-final; reguli financiare noi (lista de la §3); Store Builder publicare + checkout + conturi clienți pe magazine independente; domenii live + middleware Vercel; credite AI (debitare, cumpărare, facturare); editor imagini AI; coada de moderare AI; rambursuri Sameday varianta B; AWB live; facturare abonamente; „Alt domeniu de activitate” și „Site de prezentare” (activări noi; codul păstrat pentru Studio); Artfest Studio (amânat).

## 6. Ordinea de publicare
`frontend/vercel.json` nu oprește deploymentul din Git: dacă proiectul Vercel e legat de GitHub, push-ul pe `main` pornește IMEDIAT un deployment Production. Render are Auto-Deploy oprit, dar deployul manual Render ia commitul din GitHub, deci push-ul trebuie să existe înaintea lui.
1. Snapshot / branch Neon al producției.
2. Migrațiile (host direct): `migrate status` → `migrate deploy` → `migrate status`. Codul vechi funcționează pe schema nouă.
3. Vercel: oprirea temporară a deploymentului automat (Settings → Git → Ignored Build Step: „Don’t build anything”, sau deconectarea temporară a ramurii Production).
4. Commit + push pe `main` (doar cu aprobarea dumneavoastră).
5. Render: Manual Deploy → „Deploy latest commit”; așteptare „Live”; verificările de backend din §7.
6. Vercel: reactivarea deploymentului automat, apoi Redeploy al ultimului commit (Production); verificările de frontend din §7.
7. Ulterior, separat: activarea limitelor (§4).
Alternativă fără pasul 3: push, Vercel publică frontendul nou în ~2 minute, iar Render trebuie pornit imediat; între timp frontendul nou poate apela rute noi încă inexistente (erori 404 temporare). Nerecomandată.
Build final frontend: verificat local 24.12 (`vite build`, 3189 module, fără erori; doar avertismentul existent despre fragmente > 500 kB; niciun test în pachet).

## 7. Verificări după publicare
- autentificare pe cele 3 roluri (client, furnizor, Admin), inclusiv Google și conturi blocate;
- `GET /api/vendors/store/:slug/products/limits` → maxProducts null (înainte de activare);
- creare produs din formular + editare produs vechi + coș/checkout + comandă existentă deschisă;
- Admin: editare produs, comenzi, domenii (finanțe), onboarding („Alt domeniu” = „În curând”);
- comision pe o comandă nouă = politica „2026-12”; fără transferuri / facturi neașteptate;
- jurnale Render fără P2021 / P2022; webhook Stripe 200.

## 8. Revenire
- Cod: Render „Rollback” la deployul anterior; Vercel „Promote” deploymentul anterior. Migrațiile sunt aditive (analiza de compatibilitate aprobată): codul vechi funcționează pe schema nouă, deci NU se revin migrațiile.
- Limite: secțiunea 3 din SQL. „Alt domeniu”: `available: true` în ambele fișiere de configurare + deploy.
- Date: snapshotul Neon de la pasul 1, doar la incident grav de date.
