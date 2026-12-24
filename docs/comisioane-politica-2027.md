# Politica de comision unică (2027-01-flat): Basic 5%, Pro 0%, Business 0%

Stare: implementată local (necomisă), OPRITĂ. Producția rămâne pe politica actuală până la aprobarea
condițiilor comerciale și a termenilor, apoi rularea scriptului de activare cu data anunțată.

## Regula

| Plan | Comision Artfest din vânzări |
|---|---|
| Basic (și orice plan fără abonament activ) | 5% |
| Pro | 0% |
| Business | 0% |

- Comisionul nu mai depinde de proveniența clientului: comandă proprie / Artfest, domeniu, cod de reducere,
  colecție, campanie, link de recomandare, sursa de trafic.
- Atribuirea rămâne pentru statistici și marketing: `Shipment` și snapshot-ul păstrează `attributionSource` și
  `orderChannel`.
- Baza este valoarea produselor după reducerile finanțate de vânzător, fără transport și fără TVA (pentru
  plătitorii de TVA).
- Reducerile finanțate de Artfest nu scad suma cuvenită vânzătorului: aceasta este (plătit + reducere Artfest) ×
  (1 − procent). Este regula „full” deja existentă pentru comenzile cu snapshot.
- Pe Pro și Business nu se emite factură de comision cu valoare zero: `vendorCommissionInvoiceService` sare
  totalurile ≤ 0 (`SKIPPED_NO_COMMISSION`).
- Transportul, procesarea plăților și alte servicii (de exemplu ambalarea la Târg) rămân separate. Comisioanele
  de alt tip (recomandare, influencer, Târg) nu sunt modificate de această politică.

## Sursa unică

- `backend/src/config/commissionPolicy.js` conține procentele celor două politici: `2026-12` (cea actuală, din
  `PLAN_COMMISSIONS`) și `2027-01-flat`.
- `backend/src/services/commissionPolicy.js` decide ce politică se aplică la un moment dat (funcții pure).
- `backend/src/services/effectivePlan.js` returnează procentele planului efectiv sub politica în vigoare.
  Toate fluxurile citesc procentele de aici:
  - checkout (cu și fără cont);
  - oferte;
  - comenzi manuale ale vânzătorului;
  - abonamentul.
- Frontend: `GET /api/billing/plans` → `commissionPolicy`, citit prin
  `frontend/src/features/commissionPolicy/useCommissionPolicy.js`.
  - Procentele nu sunt scrise în interfață.
  - Fără răspuns de la server se afișează politica actuală.

## Activarea (fără `.env`, fără migrație)

Data de intrare în vigoare se salvează pe planul Basic, în `SubscriptionPlan.meta.commissionPolicy =
{ version, effectiveFrom, setAt }`. O scrie doar scriptul de mai jos. Seed-ul abonamentelor o păstrează
neschimbată.

```bash
cd backend
node scripts/commissionPolicyActivation.mjs                                     # starea
node scripts/commissionPolicyActivation.mjs --from=2027-01-01T00:00:00+02:00    # simulare
node scripts/commissionPolicyActivation.mjs --from=<dată> --apply --endpoint=ep-xxx
node scripts/commissionPolicyActivation.mjs --clear --apply --endpoint=ep-xxx   # anulare (cu --force dacă e deja în vigoare)
```

- Implicit, scriptul doar simulează.
- `--apply` cere endpointul Neon scris explicit (aceeași protecție ca seed-ul).
- O dată din trecut este refuzată; `now` înseamnă din acest moment.
- Pagina de abonamente arată noua structură doar de la data de intrare în vigoare.
- Asistentul AI vede politica după cel mult 60 de secunde, interfața după cel mult 30 de secunde (cache).

## Protecția datelor existente

- Fiecare comandă nouă are `ShipmentCommissionSnapshot` cu procentul, planul și `rulesVersion`
  (`2027-01-flat` sau `2026-12`), fixat la plasare.
- Ledger-ul COD, decontul CARD și retururile citesc snapshot-ul, nu planul curent.
  - Upgrade-ul, downgrade-ul, expirarea sau anularea activării nu schimbă comenzile plasate.
- Comenzile istorice, fără snapshot, rămân pe regula de la data lor. Calea istorică din `effectivePlan` nu
  vede niciodată politica nouă.
- Facturile, deconturile, soldurile și înregistrările existente nu sunt rescrise. Nu există script de
  recalculare.
- Retururile parțiale clasifică liniile după procentul din snapshot (`earning.commissionFlat`). Returul unei
  comenzi plasate pe politica veche rămâne pe politica veche.

## Planurile fără abonament activ

- Expirat, `past_due` după cele 3 zile de grație, fără abonament: Basic 5%.
- În grație (reînnoire Stripe neîncasată): procentul planului plătit.
- Rândurile arhivate `pro_legacy_*` / `business_legacy_*` primesc procentul Pro / Business. Orice alt cod
  necunoscut (de exemplu `premium`) primește Basic 5%.

## Ce s-a modificat

**Backend:**

- `config/commissionPolicy.js` (nou)
- `services/commissionPolicy.js` (nou)
- `effectivePlan.js`
- `commissionSnapshot.js`
- `shipmentCommission.js`
- `shipmentCommissionGroups.js` (un singur grup „plan” sub politica unică)
- `refundLedger.js`
- `subscriptionRoutes.js` (`/billing/plans` → `commissionPolicy`)
- `stripe.subscriptions.js` (`commissions.flat`)
- `adminSubscriptionRoutes.js` (`commissionPolicy` în lista Admin)
- `planServices/vendorPlanServices.js` (beneficiul de comision)
- `prisma/seed-subscription-plans.mjs` (păstrează activarea)
- `scripts/commissionPolicyActivation.mjs` (nou)
- asistentul AI:
  - `ai/commissionPolicyKnowledge.js` (nou)
  - `knowledgeRetrieval.js`
  - `vendorPlatformKnowledge.js`
  - `assistantVendorPlatformRoutes.js`
  - `manifests/subscriptionsPlans.manifest.js` (două răspunsuri vechi corectate)

**Frontend:**

- `features/commissionPolicy/*` (nou)
- pagina de abonamente:
  - `VendorSubscriptionPlans.jsx`: carduri, tabel de comparație, subtitlu; `PlanPicker` primește planurile
    transformate, fără modificări în `PlanPicker.jsx`
- onboarding, pasul 3 (`OnBoardingServices.jsx`)
- „Abonamentul tău” (`subscriptionView.js`)
- textele codurilor, colecțiilor și recomandărilor (`commissionTexts.js`)
- fișa furnizorului din Admin (`AdminVendorPlansPage.jsx`)

**Fără migrații Prisma.** Se folosesc tabelul `ShipmentCommissionSnapshot` (migrația `20261207140000`, deja
aplicată pe DEV; pe producție încă neaplicată) și `meta`-ul planului Basic.

## Puncte deschise

1. **Reduceri finanțate de Artfest pe Pro / Business.** La comision 0%, suma datorată de Artfest apare la
   COD ca sold negativ (`commissionNet` < 0), care nu poate fi compensat de o factură de comision. La CARD
   vânzătorul o primește prin decont.
   - Decizia: plată separată, credit sau excluderea din reducerile Artfest.
2. **Recomandări între vânzători și influenceri.** Remunerația se calculează din comisionul net. Pe Pro /
   Business aceasta devine 0 (testat). Inventarul complet și impactul: secțiunea „Recomandări” de mai jos.
3. **Termenii vânzătorilor** (`vendor_terms` v2: §13.3, §16.2, §16.4, §23.6–23.7, §24.5, §26.2).
   - Proiectul de modificare: `backend/legal/drafts/commission_policy_2027/propunere-acord-vanzatori.md`.
   - Notificare cu cel puțin 15 zile înainte (Regulamentul P2B).
4. **Migrația snapshot pe producție** (`20261207140000`) trebuie aplicată înainte de deploy, independent de
   această politică.

## Teste

- `backend/src/routes/orderCommissionSnapshot.e2e.test.js`, secțiunea „Politica de comision unică”, pe rutele
  reale de checkout:
  - Basic, Pro și Business × COD și CARD × comandă proprie și Artfest;
  - campanie, cod propriu, colecție;
  - coș cu mai mulți vânzători;
  - reduceri Artfest;
  - expirare, past_due, grație;
  - activare programată;
  - schimbări după plasare;
  - comenzi istorice;
  - retururi parțiale și totale COD și CARD;
  - factura zero.
- `backend/src/services/commissionPolicy.test.js`: rezolvarea politicii, planul efectiv, scriptul de activare,
  seed-ul, asistentul AI.
- `frontend/src/features/commissionPolicy/commissionPolicyView.test.js`: carduri, tabel, „Abonamentul tău”,
  textul codurilor, Admin.

## Recomandări: impactul politicii unice (inventar 2026-12-12, nimic modificat)

Remunerația pentru recomandări se calculează ca procent din comisionul net Artfest al componentei vândute:
- vânzătorul-promotor primește implicit 20% (`vendor_terms` v2 §26.2);
- influencerul primește procentul acceptat în colaborare.

Sub politica unică:

| Vânzătorul care vinde produsul | Comision Artfest | Remunerația promotorului |
|---|---|---|
| Basic | 5% | 20% din 5% = 1% din valoarea produsului (înainte: 20% din 12% = 2,4%) |
| Pro / Business | 0% | 0 |
| Basic, cu reducere Artfest peste comision | negativ | 0 (plafonată la zero, nu devine sumă negativă) |

Nu sunt afectate:
- colaborările Artfest Creators (onorariu fix în lei);
- Programul Ambasadorilor (luni gratuite de abonament, nu bani din comision);
- vânzările proprii (nici înainte nu aduceau remunerație).

Impactul actual pe date este nul, pentru că toți vânzătorii sunt pe Basic (planurile plătite sunt inactive).
La Basic, remunerația scade de la aproximativ 2,4% la 1% din valoare. Remunerațiile deja confirmate nu se
schimbă: se calculează din snapshot-ul comenzii.

### Texte și beneficii care promit remunerație din recomandări

**Vânzători (interfață):**
- `frontend/src/pages/Vendor/CatalogProduse/VendorReferralEarnings/VendorReferralEarnings.jsx`:
  - „Pentru produsele altor vendori, poți primi câștig din recomandări, calculat din marja eligibilă rămasă
    Artfest”;
  - cardul „Câștig din recomandări”;
  - „Comenzi pentru care remunerația a fost confirmată”.
- `frontend/src/pages/Vendor/CatalogProduse/VendorCollections/VendorCollectionsTab.jsx`, rândurile 416, 431,
  435 și 751: „pentru produsele altor magazine poți primi remunerație din recomandare”.
- `frontend/src/pages/Vendor/CatalogProduse/VendorDiscountCodesTab/VendorDiscountCodesTab.jsx`, rândul 1638:
  „tu primești un comision de recomandare separat”.
- Navigația vânzătorului: secțiunea „Recomandări” (`vendorNavigation.js`).

**Influenceri:**
- `InfluencerDashboardPage.jsx`: „Remunerația ta”, „Primești remunerația”, propunerea de procent.
- Admin `AdminInfluencersTab.jsx`, rândul 2881: „influencerul va primi 20% din comisionul Artfest aferent
  comenzilor eligibile”.

**Admin (doar raportare):**
- `VendorCommissionBreakdownModal.jsx`: „Remunerații promoteri”.
- `AdminVendorCampaignsTab.jsx`, `AdminVendorDiscountCodesTab.jsx`: „Remunerație promoter”.

**Documente juridice (publicate):**
- `vendor_terms` v2:
  - §23.7: codul „Toate produsele” aduce remunerație pentru produsele altor vânzători;
  - §24.6: colecțiile;
  - §26.2: 20% din comisionul net;
  - §26.7: retururi.
- `influencer_terms` v1:
  - §6–7: procent din comisionul Artfest; „dacă baza eligibilă este zero, remunerația este zero” acoperă deja
    cazul Pro/Business;
  - §8: eligibilitate.
- `cookies` v2: atribuirea pentru „Comision sau remunerație”.

Recomandare (de decis):
- textele vânzătorilor ar trebui să precizeze „doar pentru produsele magazinelor pe planul Basic”;
- altfel, o remunerație fixă sau un procent din valoarea produsului, plătit de Artfest (cost nou).

Proiectul de termeni (`backend/legal/drafts/commission_policy_2027/`) are deja varianta pentru §26.2.
