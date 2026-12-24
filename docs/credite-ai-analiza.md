# Credite AI: inventar, separarea consumului și arhitectura portofelului

Analiză din 2026-12-09, făcută exclusiv prin citirea codului, completată în aceeași zi cu deciziile din §0
și cu etapa de protecție, centralizare și monitorizare (§10). Creditele NU se aplică: nimeni nu e blocat,
nimic nu se scade, nu există pachete Stripe și nicio migrație nouă.

## 0. Decizii (2026-12-09)

1. Alocarea rămâne: Basic 20, Pro 100, Business 300 de credite gratuite lunar.
2. **Asistentul AI Artfest e gratuit în toate abonamentele**, strict pentru întrebări informative și ajutor
   privind utilizarea platformei. Beneficiul apare în prezentarea tuturor planurilor:
   „Asistent AI gratuit pentru întrebări și utilizarea platformei.”
3. Consumă credite: **generarea, analiza, configurarea și automatizarea** făcute la cererea furnizorului,
   inclusiv acțiunile cerute prin asistent (ex. „schimbă prețul produsului X”).
4. Nu consumă credite: întrebările și explicațiile; moderarea, verificarea produselor și orice operațiune
   internă Artfest; acțiunile cumpărătorilor.
5. Când asistentul gratuit ar porni o acțiune care consumă credite, utilizatorul e informat **înainte** despre
   cost și confirmă executarea.
6. Clasificarea și verificarea se fac **în backend**: asistentul gratuit nu poate fi folosit pentru a ocoli creditele.
7. Pentru întrebările gratuite rămân protecții anti-abuz configurabile, fără efect asupra utilizării normale.

Creditele comerciale rămân cele decise: Basic 20, Pro 100, Business 300 gratuite lunar, plus credite
suplimentare cumpărate separat.

Prețuri folosite pentru estimări (USD / 1M tokeni, de verificat la tariful curent OpenAI):
`gpt-4.1` 2 intrare / 8 ieșire; `gpt-4.1-mini` 0,4 / 1,6; `gpt-4.1-nano` 0,1 / 0,4.
O imagine trimisă cu `detail: "high"` costă aproximativ 765 tokeni la `gpt-4.1` (1024×1024).
Curs orientativ: 1 USD ≈ 4,6 lei. Tokenii sunt estimați din mărimea prompturilor din cod (~3,5 caractere/token),
nu măsurați: costurile reale trebuie confirmate cu jurnalizarea din etapa 1 (§7).

Atenție la calendar: `gpt-4.1` se retrage pe 14.01.2027, iar `gpt-image-1` e deja oprit. Prețul în credite al unei
acțiuni nu trebuie legat de model (§3.2), ca migrarea modelelor să nu schimbe ce plătește furnizorul.

## 1. Inventarul funcționalităților AI

Clientul OpenAI comun (`backend/src/lib/openai.js`) e creat fără opțiuni, deci are valorile implicite ale SDK-ului:
**2 reîncercări automate** (la 408/409/429/5xx/erori de conexiune) și **timeout de 10 minute**. Unde tabelul spune
„implicit SDK”, o cerere eșuată poate fi trimisă de până la 3 ori și facturată de fiecare dată.

### 1.1 Acțiuni solicitate de furnizor

| Funcționalitate | Endpoint și fișier | Model | Apeluri / acțiune | Tokeni estimați (intrare / ieșire) | Cost orientativ / acțiune | Limite existente | Erori și reîncercări |
|---|---|---|---|---|---|---|---|
| Analiză produs din fotografii (Smart Listing, editor produs) | `POST /api/ai/product-analyze`, `routes/aiRoutes.js:603` | gpt-4.1, vision | 1 | ~2.000 + 765/imagine / ~800 | 1-4 imagini: 0,012-0,019 USD | doar rol VENDOR/ADMIN | implicit SDK; fără `max_output_tokens` |
| Grupare loturi de fotografii în produse | `POST /api/ai/product-batch-group`, `aiRoutes.js:1025` | gpt-4.1, vision | 1 (până la 20 de imagini, `MAX_BATCH_CLUSTER_IMAGES`) | ~1.300 + 765/imagine / ~1.500 | 20 de imagini: ~0,045 USD | max. 20 de imagini; rol | implicit SDK |
| Asistent ordine / completare produs | `POST /api/ai/product-order-assistant`, `aiRoutes.js:1257` | gpt-4.1 | 1 | ~1.500 / ~600 | ~0,008 USD | rol; text tăiat la 3.000 caractere | implicit SDK |
| Îmbunătățire imagine produs | `POST /api/ai/product-image-enhance`, `aiRoutes.js:1609` | gpt-image-1 | 1 | imagine, calitate medium | ~0,04-0,07 USD | **oprit** (`aiImageEditingGate`, 503) | - |
| Calculator de preț (conversație) | `POST /api/ai/price-calculator/turn`, `vendorCostProfitAiRoutes.js:378` | gpt-4.1 | 1 / mesaj | ~2.500 + istoric / ~800 | ~0,012 USD / mesaj | rol | implicit SDK |
| Costuri din fotografie | `POST /api/ai/costing/analyze-image`, `vendorCostProfitAiRoutes.js:906` | gpt-4.1, vision | 1 | ~1.500 + 765 / ~600 | ~0,010 USD | rol | implicit SDK |
| Comenzi rapide asistent (costuri) | `POST /api/ai/assistant/command`, `vendorAssistantCommandsRoutes.js:56` | gpt-4.1 | 1 | ~1.200 / ~400 | ~0,006 USD | rol | implicit SDK |
| Asistent platformă vânzător | `POST /api/assistant/vendor-platform/ask`, `assistantVendorPlatformRoutes.js:391` | gpt-4.1 | 1 | ~1.500 + istoric / ~600 | ~0,008 USD | autentificare | implicit SDK |
| Copilot (vânzător, influencer, client) | `POST /api/assistant/copilot/ask`, `assistantCopilotRoutes.js:638` -> `ai/copilotRouter.js` | gpt-4.1-mini (clasificare) + gpt-4.1 (răspuns / acțiune) + gpt-4.1-mini (căutare în ghid) | 1-3 / mesaj | clasificator ~9.000 (prompt de ~31 KB) / ~300; răspuns ~2.000 / ~600 | ~0,005 USD doar clasificare; ~0,015 USD cu răspuns AI | **niciuna** (`optionalAuth`, merge și fără cont) | implicit SDK |
| „Găsește produse cu AI” în colecții | `vendorCollectionsRoutes.js:1672` | gpt-4.1-mini (doar mini/nano permise) | 1 | ~3.000 / max. 1.500 | ~0,004 USD | **singura cu cote persistente**: 5/zi/furnizor, 50/zi global, 5 USD/lună (`AiUsageDaily`); oprit implicit | `maxRetries: 0`, timeout 20 s, cotă păstrată dacă eroarea poate fi facturată |

### 1.2 Acțiuni solicitate de cumpărător sau vizitator

| Funcționalitate | Endpoint și fișier | Model | Apeluri | Cost orientativ | Limite existente | Erori |
|---|---|---|---|---|---|---|
| Chat asistent general | `POST /api/assistant/chat`, `assistantChatRoutes.js:280` | gpt-4.1-mini (`ASSISTANT_ROUTER_MODEL`) | 1 | ~0,002 USD | **niciuna, fără autentificare** | implicit SDK |
| Copilot pentru client / vizitator | vezi 1.1 | idem | 1-3 | până la ~0,015 USD | **niciuna** | implicit SDK |
| Căutare produse după text / cadouri / buget | `POST /api/assistant/products/search`, `/gift-recommendations`, `/search-by-budget`, `assitantRoutes.service.js:599` | gpt-4.1 | 1 | ~1.500 / ~500: ~0,007 USD | **niciuna, fără autentificare** | implicit SDK |
| Rafinarea căutării | `POST /api/assistant/products/refine-search`, `service.js:789` | gpt-4.1 | 1 | ~0,008 USD | niciuna | implicit SDK |
| Căutare după fotografie | `POST /api/assistant/products/search-by-image`, `service.js:456` | gpt-4.1, vision | 1 | ~0,006 USD | 10 / oră / IP | implicit SDK |
| Cerere client: analiză text | `POST /api/customer-requests/analyze`, `customerRequestsRoutes.js:3267` | gpt-4.1 (moderare) + gpt-4.1 (analiză) | 2 | ~0,012 USD | autentificare | implicit SDK |
| Cerere client: moderare imagine | `POST /api/customer-requests/moderate-image`, `:3035` | gpt-4.1, vision | 1 | ~0,005 USD | autentificare; la fluxul fără cont 10/oră/IP | implicit SDK |
| Verificare fotografii vs cantitate (personalizare) | `customizationQuantityRoutes.js` -> `services/customizationQuantityCheck.js` | gpt-4.1-mini | 0-1 (doar la ambiguitate) | ~0,001 USD | 10 / 10 min / IP + plafon orar | timeout 4 s, `max_output_tokens: 30` |
| Căutare vizuală CLIP | `imageSearchRoutes.js`, `lib/embeddings.js` | model local CLIP | - | fără cost API | oprit (`CLIP_MODEL_ENABLED`) | - |

Recomandările AI pentru influenceri (`POST /api/influencer/collections/ai-recommend`, `influencerCollectionRoutes.js:683`,
gpt-4.1-mini, ~0,003-0,01 USD) sunt un al patrulea tip de actor: nici furnizor, nici cumpărător.

### 1.3 Operațiuni interne Artfest

| Operațiune | Unde | Model | Când rulează | Cost orientativ | Limite | Erori |
|---|---|---|---|---|---|---|
| Moderarea produsului (text + imagini) | `services/productAiModeration.js`, apelată din `vendorProductRoutes.js` și coada `productModerationQueue.js` | gpt-4.1, vision `detail: high` | la creare / modificare produs; un apel la fiecare 6 imagini | ~0,016 USD / lot de 6 imagini | timeout configurabil; coadă cu hash de conținut | coada: `maxRetries: 0` |
| Verificare înainte de publicare | `services/productPublishAiCheck.js` | gpt-4.1-mini | la cererea de publicare | ~0,002 USD | timeout 12 s | doar timeout |
| Moderarea mesajelor din marketplace | `services/marketplaceMessageModeration.js:405`, apelată din oferte, cereri, mesaje | gpt-4.1 | **la fiecare mesaj** care trece filtrele locale (email, telefon, domenii) | ~0,004 USD / mesaj | niciuna | implicit SDK |
| Moderarea imaginilor din mesaje | `marketplaceMessageModeration.js:1009` | gpt-4.1, vision | la fiecare imagine trimisă | ~0,005 USD | - | implicit SDK |
| Titluri pentru feed (Merchant) | `services/feedTitleService.js` (`queueFeedTitleRefresh`), script `scripts/generateFeedTitles.mjs` | gpt-4.1 | la salvarea produsului (vânzător, Admin, import) | ~0,005 USD / produs | `FEED_TITLE_AUTOGEN=0` oprește | implicit SDK |
| Escaladare către suport | `ai/supportEscalationService.js:246` | gpt-4.1 | când copilotul nu rezolvă | ~0,008 USD | - | implicit SDK |
| Produsul zilei / Artizanul săptămânii: imagine | `adminHomepageFeatureRoutes.js:1880` | gpt-image-1 | Admin | - | **oprit** (503) | - |
| Asistent Admin | `AdminAssistantDrawer.jsx` -> copilot | ca la copilot | Admin | - | - | - |

## 2. Separarea consumului

Fiecare apel AI primește un **actor** și un **scop**, decise pe server, niciodată din corpul cererii:

| Actor | Exemple | Consumă credite furnizor? | Protecție |
|---|---|---|---|
| `VENDOR_ACTION` | analiză produs, grupare fotografii, calculator, comenzi, colecții AI | **da** (după activare) | credite + limite anti-abuz |
| `VENDOR_HELP` (`assistant_info`) | copilot și asistentul platformei pentru întrebări de utilizare | **nu** (decis, §0) | limite anti-abuz configurabile (§10.4) |
| `BUYER_ACTION` | chat, căutare AI, cereri client, verificarea cantității | nu (nu există furnizor plătitor) | limită pe utilizator / IP + buget global lunar |
| `INFLUENCER_ACTION` | recomandări colecții | nu | limită pe influencer |
| `PLATFORM_INTERNAL` | moderare produse, mesaje, imagini; verificare publicare; titluri feed; escaladare | **niciodată** | buget global + alertă |

Regula importantă: moderarea și verificarea publicării sunt declanșate de salvarea unui produs de către furnizor,
dar sunt operațiuni interne. Ele nu consumă credite, chiar dacă furnizorul a inițiat salvarea.

## 3. Portofelul de credite

### 3.1 Model de date propus (migrație viitoare, NEcreată)

- `AiCreditWallet` (una pe furnizor): `freeBalance`, `purchasedBalance`, `freeGrantedAt`, `nextFreeGrantAt`,
  `freeGrantPlan`, `freeGrantAmount`, `version`. Soldurile sunt o cache a jurnalului, actualizată în aceeași tranzacție.
- `AiCreditLedger`: jurnal **numai de adăugare**. Tipuri: `FREE_GRANT`, `FREE_EXPIRE`, `PURCHASE`, `CHARGE`,
  `REFUND`, `ADJUST_ADMIN`. Fiecare intrare are `freeDelta`, `purchasedDelta`, `reservationId`, `idempotencyKey`
  (unic) și `meta`. Din el se construiește istoricul afișat.
- `AiCreditReservation`: `vendorId`, `feature`, `credits`, `fromFree`, `fromPurchased`, `requestKey` (unic per
  furnizor), `status` (`RESERVED` / `CAPTURED` / `RELEASED` / `EXPIRED`), `expiresAt`, plus costul real
  (`model`, tokeni, `costMicroUsd`).
- `AiUsageEvent`: jurnal pentru **toate** apelurile AI, inclusiv cele interne și ale cumpărătorilor: actor, scop,
  funcționalitate, model, tokeni din `response.usage`, cost, durată, rezultat. E sursa pentru costurile reale
  și pentru bugetele globale. Poate înlocui `AiUsageDaily` sau îl poate completa.
- `AiCreditPurchase`: pachet, sumă, `stripeCheckoutSessionId` (unic), stare, legătură cu factura.

### 3.2 Prețul unei acțiuni în credite

Tabel în cod, versionat (ex. `config/aiCreditPrices.js`), independent de model:

| Acțiune | Credite propuse | Cost actual estimat |
|---|---|---|
| Mesaj calculator de preț, comandă rapidă, asistent ordine | 1 | 0,006-0,012 USD |
| Analiză produs din 1-4 fotografii, costuri din fotografie | 2 | 0,010-0,019 USD |
| Grupare fotografii | 1 credit la fiecare 4 fotografii (20 de fotografii = 5) | ~0,045 USD |
| Găsește produse cu AI (colecții) | 1 | ~0,004 USD |
| Editare imagine (după reactivare, cu alt model) | de stabilit, ~5 | ~0,05 USD |

Regulă de calibrare: **1 credit acoperă cel mult ~0,01 USD cost real** în cazul obișnuit. Prețul se afișează înainte
de execuție și e același, indiferent de tokenii consumați efectiv. Diferențele sunt absorbite de Artfest și
urmărite în `AiUsageEvent`.

### 3.3 Alocarea lunară

- **Luna calendaristică**, fusul `Europe/Bucharest`: alocarea are loc pe 1 ale lunii. „Data următoarei alocări”
  e simplu de afișat. Varianta pe aniversarea abonamentului e posibilă, dar mai greu de explicat.
- **Alocare leneșă**, fără cron obligatoriu: la prima citire sau consum din lună, o actualizare condiționată
  (`WHERE nextFreeGrantAt <= now`) resetează `freeBalance` la valoarea planului efectiv și scrie
  `FREE_EXPIRE` + `FREE_GRANT`, cu `idempotencyKey = grant:{vendorId}:{YYYY-MM}`. Fără dublă alocare la cereri simultane.
- **Creditele gratuite nu se cumulează**: restul neconsumat expiră la alocarea următoare.
- **Planul** se ia din planul efectiv al furnizorului (logica din `effectivePlan`), nu din frontend.
  - Upgrade în cursul lunii: propunere, se adaugă imediat diferența (ex. Pro -> Business: +200).
  - Downgrade sau anulare: se aplică de la alocarea următoare.
  - De decis comercial.
- **Creditele cumpărate nu expiră odată cu luna**. Valabilitatea (nelimitată sau 12 luni) e o decizie
  comercială și juridică.

### 3.4 Consumul: rezervare atomică, întâi creditele gratuite

1. Serverul calculează prețul acțiunii și primește de la client un `requestKey` (UUID per acțiune).
   Dacă există deja o rezervare cu aceeași cheie, o returnează în loc să consume din nou.
2. Într-o tranzacție scurtă, cu o singură actualizare condiționată
   (`WHERE vendorId = ? AND freeBalance + purchasedBalance >= cost`):
   - se scade întâi `fromFree = min(cost, freeBalance)`, apoi restul din `purchasedBalance`;
   - se creează rezervarea `RESERVED` cu `expiresAt` = timeout + marjă.

   Fără sold suficient, cererea e refuzată **înainte** de apelul AI.
3. Se face apelul AI cu `maxRetries: 0`, timeout explicit și `max_output_tokens`. Reîncercarea, dacă există, e
   controlată de Artfest și folosește aceeași rezervare.
4. La rezultat util, rezervarea devine `CAPTURED` și se scrie `CHARGE` în jurnal.
5. La eșec: rezervarea devine `RELEASED` și creditele revin **exact în balanțele din care au fost luate**
   (`REFUND`). Furnizorul nu plătește pentru un rezultat pe care nu l-a primit, chiar dacă OpenAI l-a facturat
   (timeout, 5xx). Costul acelui apel e înregistrat în `AiUsageEvent` ca pierdere a Artfest și intră în bugetul global.
6. Rezervările rămase `RESERVED` după `expiresAt` (proces căzut) sunt eliberate la următoarea citire a portofelului
   sau de un job de curățare.

Prevenirea consumului dublu:
- `requestKey` unic;
- un singur apel în desfășurare per furnizor și funcționalitate (blocarea din `aiUsageService.js` poate fi reutilizată);
- intrările din jurnal au `idempotencyKey` unic;
- achizițiile sunt confirmate doar din webhook-ul Stripe, idempotent pe `stripeCheckoutSessionId`.

### 3.5 Limite de protecție (independente de credite)

- Pe furnizor:
  - maximum N acțiuni pe minut și M pe zi, chiar și cu credite cumpărate;
  - limite de intrare: imagini, caractere, mărimea istoricului;
  - `max_output_tokens` pe toate apelurile contorizate.
- Pe funcționalitate: buget global lunar în USD, ca la colecții. La atingerea lui, AI-ul e indisponibil temporar,
  iar creditele nu se pierd.
- Pentru cumpărători și vizitatori:
  - limită pe IP și pe cont;
  - buget global separat;
  - căutările guest repetate servite din cache (`searchCache` există deja).
- Alertă către Admin la un consum anormal: un furnizor peste un prag zilnic sau o creștere bruscă a costului unei
  funcționalități.

## 4. Interfața viitoare

API propus (doar furnizor; serverul decide tot):

- `GET /api/vendor/ai-credits` -> `{ available, free: { remaining, granted, nextGrantAt }, purchased, mode }`
- `GET /api/vendor/ai-credits/history?cursor=` -> jurnalul paginat (dată, acțiune, credite, sursa gratuit/cumpărat, rezultat)
- `GET /api/ai/credit-prices` -> tabelul de prețuri (§3.2), ca interfața să afișeze „Costă 2 credite” înainte de execuție
- răspunsul fiecărei acțiuni contorizate include `credits: { charged, remaining }`;
  refuzul are cod clar (`insufficient_credits`, `rate_limited`, `ai_unavailable`)

În dashboard:
- un card „Credite AI” cu disponibile, gratuite rămase, cumpărate și data următoarei alocări;
- un istoric paginat;
- prețul afișat pe fiecare buton AI: „Analizează fotografiile · 2 credite”.

## 5. Compatibilitate și activare treptată

Un singur comutator, `AI_CREDITS_MODE`, cu patru valori:

| Valoare | Efect | Blochează furnizorii? |
|---|---|---|
| `off` (implicit) | comportamentul de azi | nu |
| `observe` | se scrie doar `AiUsageEvent` (cost real pe actor și funcționalitate) | nu |
| `shadow` | se calculează și se înregistrează consumul „ca și cum”, se afișează soldul ca previzualizare | nu: lipsa creditelor doar se jurnalizează |
| `enforce` | rezervare obligatorie; fără credite, acțiunea e refuzată | da, doar pentru funcționalitățile din `AI_CREDITS_ENFORCED_FEATURES` |

Opțional, `AI_CREDITS_BETA_VENDOR_IDS` pentru testarea `enforce` pe câteva conturi. Furnizorii nu sunt blocați
înainte de lansarea oficială: până atunci sistemul rulează în `observe` sau `shadow`.

Introducerea fără a afecta funcționalitățile existente:
- un modul comun `services/ai/aiCall.js` primește `{ feature, actor, vendorId, requestKey, priceCredits }` și apelează
  OpenAI. Apelurile directe la `openai.responses.create` sunt mutate pe rând în acest modul, o funcționalitate pe
  commit, fiecare cu testele ei;
- în `off`, modulul doar trece cererea mai departe, deci migrarea e neutră;
- `aiUsageService.js` (colecții) e primul candidat: are deja rezervare atomică și restituire.

## 6. Riscuri existente, găsite la inventar (neremediate acum)

1. **Endpointuri AI fără autentificare și fără limită efectivă**: `/api/assistant/chat`, `/api/assistant/copilot/ask`
   (până la 3 apeluri și un prompt de ~9.000 de tokeni la clasificare), căutările text din `/api/assistant/products/*`.
   Doar căutarea după fotografie are limită (10/oră/IP). Corectură: limitatorul general `apiLimiter` (3.000 de cereri /
   15 min / IP) e montat prin `apiChain`, dar rulează implicit în modul „observe”, deci nu blochează. Un script poate
   genera cost nelimitat. Parțial adresat în §10 (limite dedicate, încă în „observe”).
2. **Reîncercări implicite**: majoritatea apelurilor folosesc clientul fără opțiuni (2 reîncercări, timeout de 10 minute).
3. **Fără `max_output_tokens`** la majoritatea apelurilor.
4. **Moderarea fiecărui mesaj cu gpt-4.1**: costul crește liniar cu volumul de mesaje. Candidat pentru gpt-4.1-mini
   sau `omni-moderation` (gratuit), după evaluare.
5. **Titlurile de feed regenerate cu gpt-4.1 la fiecare salvare** de produs, dacă textul relevant s-a schimbat.
6. **Retragerea `gpt-4.1` pe 14.01.2027** atinge aproape toate funcționalitățile. Migrarea modelelor e un proiect separat.

Remedierea lor limitează accesul actual, deci cere aprobare separată.

## 7. Implementare etapizată

| Etapă | Conținut | Migrație | Efect pentru furnizori |
|---|---|---|---|
| 1. Măsurare | `aiCall.js` + `AiUsageEvent`; mutarea apelurilor una câte una; tokeni reali din `response.usage`; `AI_CREDITS_MODE=observe` | da (1 tabel) | niciunul |
| 2. Protecție (separat aprobată) | limite pe endpointurile publice, `maxRetries` și `max_output_tokens` explicite, bugete globale pe funcționalitate | nu | niciunul pentru utilizare normală |
| 3. Portofel în umbră | `AiCreditWallet`, `AiCreditLedger`, `AiCreditReservation`; alocare lunară leneșă; prețuri în credite; `shadow` | da | niciunul; se vede soldul ca previzualizare |
| 4. Interfață | card „Credite AI”, istoric, preț pe butoane, Admin: consum pe furnizor și pe funcționalitate | nu | doar informativ |
| 5. Calibrare | 4-8 săptămâni de date reale -> ajustarea prețurilor în credite și a limitelor | nu | - |
| 6. Aplicare | `enforce` pe funcționalitățile alese, odată cu lansarea Pro / Business; actualizarea termenilor | nu | acțiunile contorizate cer credite |
| 7. Cumpărare | pachete prin Stripe Checkout (plată unică), webhook idempotent, factură; `AiCreditPurchase` | da | credite suplimentare |

Fiecare etapă: teste permanente în repo, fără apeluri reale către OpenAI (clientul e injectat sau simulat, cum se face
deja în `customizationQuantityCheck` și în coada de moderare).

## 8. Estimarea costurilor pentru Artfest

### 8.1 Costul maxim al creditelor gratuite

Calcul la ~0,01 USD per credit, cu toate creditele consumate:

| Plan | Credite / lună | Cost maxim / furnizor / lună | Raportat la preț |
|---|---|---|---|
| Basic | 20 | ~0,20 USD ≈ 0,9 lei | gratuit |
| Pro | 100 | ~1,00 USD ≈ 4,6 lei | ~3% din 149 lei (~4,6% din 99 lei, cu oferta) |
| Business | 300 | ~3,00 USD ≈ 13,8 lei | ~4,6% din 299 lei |

În practică, cei mai mulți furnizori consumă mult sub plafon. Exemplu: 500 de furnizori Basic care consumă tot
înseamnă ~100 USD/lună. Creditele cumpărate se pot vinde cu o marjă, de exemplu 100 de credite la 15-20 lei,
față de un cost maxim de ~4,6 lei. Prețul de vânzare e o decizie comercială.

### 8.2 Costul operațiunilor interne

Acestea nu sunt acoperite de credite. Scenariu ilustrativ pe lună:

| Volum | Cost |
|---|---|
| 2.000 de salvări de produs (moderare ~0,016 + titlu feed ~0,005) | ~42 USD |
| 5.000 de mesaje moderate (~0,004) | ~20 USD |
| 1.000 de verificări la publicare (~0,002) | ~2 USD |
| **Total** | **~64 USD ≈ 295 lei** |

### 8.3 Costul cumpărătorilor și vizitatorilor

Depinde de trafic. 10.000 de căutări sau mesaje AI pe lună înseamnă ~20-150 USD, după mixul mini / gpt-4.1. Fără
limite (§6.1), un abuz poate depăși orice buget, de aceea etapa 2 e recomandată înaintea lansării.

### 8.4 Efort de dezvoltare (orientativ)

- Etapele 1-2: 3-5 zile.
- Etapa 3: 4-6 zile.
- Etapa 4: 2-3 zile.
- Etapa 7: 3-4 zile, plus facturarea.

## 9. Decizii necesare

1. Copilotul și asistentul platformei pentru întrebări de utilizare: gratuite cu plafon (recomandat) sau contorizate?
2. Alocarea pe luna calendaristică (recomandat) sau pe aniversarea abonamentului?
3. La upgrade în cursul lunii: diferența se adaugă imediat?
4. Valabilitatea creditelor cumpărate și prețul pachetelor.
5. Restituirea creditelor la eșecurile facturate de OpenAI (recomandat: da, costul e al Artfest).
6. Aprobarea separată pentru limitele din §6 înainte de lansare.

## 10. Etapa de protecție, centralizare și monitorizare (implementată local, 2026-12-09)

Nicio funcționalitate AI nu se schimbă pentru utilizatori: aceleași modele, prompturi, opțiuni și răspunsuri.

### 10.1 Registrul central - `backend/src/config/aiFeatures.js`
Fiecare funcționalitate AI are o categorie: `assistant_info` (gratuit), `vendor_action` (consumă credite, cu preț
fix pe acțiune), `buyer_action`, `influencer_action`, `platform_internal` (niciodată credite). Tot de aici:
`creditCostFor` (costul înainte de execuție), tabelul de prețuri și modurile:
- `AI_CREDITS_MODE`: `off` (implicit) | `observe` | `shadow`. `enforce` nu e disponibil încă și e tratat ca `shadow`.
- `AI_USAGE_MONITOR`: din 2026-12-10 `auto` (implicit) | `db` | `memory` | `log` | `off` - vezi §11.2.

### 10.2 Atribuirea pe server, fără ocolire
- Clientul OpenAI comun (`lib/openai.js`) e instrumentat transparent: același rezultat, aceeași eroare, aceleași
  opțiuni; `withOptions` rămâne instrumentat.
- Funcționalitatea vine **doar** din server: middleware pe rută (`middleware/aiRouteProtection.js` -> `AI_ROUTE_FEATURES`)
  sau `aiResponsesCreate(client, feature, ...)` în servicii (`services/ai/aiUsageContext.js`). Contextul interior îl
  înlocuiește pe cel exterior: moderarea pornită dintr-o salvare de produs e `platform_internal`.
- În copilot, fiecare apel are funcționalitatea lui: clasificarea și răspunsul din ghid sunt gratuite, iar
  interpretarea unei acțiuni în cont este `assistant_platform_action` (contorizată, 1 credit). Creditele se leagă de
  apelul AI real, nu de endpointul ales de client, deci o acțiune trecută prin asistentul gratuit e tot contorizată.
- Un test permanent eșuează dacă apare un fișier nou cu apeluri AI neatribuite.
- Contextul supraviețuiește uploadurilor multipart (multer): emit-ul cererii e legat de context.

### 10.3 Confirmarea costului în asistent - `services/ai/aiCreditConfirmation.js`
Cu `AI_CREDITS_CONFIRM_ACTIONS=1`, înaintea apelului AI pentru o acțiune, copilotul răspunde cu
`resultType: "credit_confirmation"` (cost + jeton). Jetonul e semnat de server (HMAC, `AI_CREDITS_CONFIRM_SECRET` sau
`JWT_SECRET`), expiră în 10 minute și e legat de utilizator, acțiune, mesaj și cost. Clientul îl retrimite în
`conversationContext.creditConfirmation`. **Implicit oprit**. Din 2026-12-10 interfața asistentului furnizorului
tratează acest răspuns (§11.5); comutatorul se pornește doar la lansarea creditelor.

### 10.4 Anti-abuz pentru asistentul gratuit și căutările AI publice
Limite pe IP, doar pentru POST (`aiRouteProtection.js`), configurabile:
- asistent (`/api/assistant/chat`, `/copilot/ask`, `/vendor-platform/ask`): `RATE_AI_ASSISTANT_10MIN_MAX` (40), `RATE_AI_ASSISTANT_DAILY_MAX` (300);
- căutări AI (`/api/assistant/products/*`, `/api/customer-requests/analyze`): `RATE_AI_SEARCH_10MIN_MAX` (60), `RATE_AI_SEARCH_DAILY_MAX` (400).
`AI_ASSISTANT_LIMIT_MODE`: `observe` (implicit, doar jurnalizează), `enforce` (429 `ai_rate_limited`), `off`.
Recomandare: câteva zile în `observe` în producție, apoi `enforce`.

### 10.5 Monitorizarea
- Fiecare apel: funcționalitate, categorie, rol, id utilizator, model, tokeni reali (`response.usage`), cost estimat,
  durată, rezultat, dacă eșecul poate fi facturat și creditele „în umbră” (doar acțiuni reușite ale furnizorului,
  doar cu `AI_CREDITS_MODE` pornit). Fără conținutul cererilor sau al răspunsurilor.
- *(Înlocuit în 2026-12-10 de tabelul separat `AiUsageStat`, §11.2.)* `memory`: contoare în proces; `log`: o linie JSON per apel; `db`: agregate zilnice în tabelul existent
  `AiUsageDaily` (`scope` = `m:<categorie>`, separat de cotele colecțiilor), fără migrație nouă. Scrierea nu
  întârzie și nu blochează apelul AI. Atenție: tabelul vine din migrația `20261019120000_add_ai_usage_daily`;
  dacă nu e aplicată pe mediu, modul `db` doar avertizează o dată și continuă în memorie.
- Admin: `GET /api/admin/ai-usage` (rezumat, moduri, limite, registru, prețuri) și
  `GET /api/admin/ai-usage/daily?days=30` (agregate din DB). Interfața Admin urmează.

### 10.6 Ce rămâne pentru etapele următoare
- Interfața Admin pentru monitorizare; câteva zile de date reale (`AI_USAGE_MONITOR=db` + `AI_CREDITS_MODE=observe`).
- `maxRetries` și `max_output_tokens` explicite pe apelurile contorizate (schimbă comportamentul -> aprobare separată).
- Portofelul (§3), cu migrații aprobate; interfața asistentului pentru confirmare; apoi `enforce` la lansare.
- Prompturile asistentului gratuit: limitarea explicită la întrebări de utilizare, ca să nu poată genera
  conținut (descrieri, texte) gratuit. Azi răspunsul din ghid e limitat doar de prompt și de limitele de mai sus.

## 11. Etapa 2: Admin, monitorizare persistentă, configurare din Admin (implementată local, 2026-12-10)

Neutru implicit: aceleași modele, prompturi și răspunsuri, nicio debitare de credite, accesul furnizorilor neschimbat.
Singurele schimbări de comportament apar doar după acțiuni explicite din Admin (oprirea unei funcționalități,
modul limitelor) sau după aplicarea migrației (statisticile încep să fie salvate).

### 11.1 De ce un tabel separat, nu `AiUsageDaily`
| Criteriu | `AiUsageDaily` (refolosit) | `AiUsageStat` (nou) - **ales** |
|---|---|---|
| Interferență cu cotele colecțiilor | același tabel cu rândurile de cotă și lock-uri (`lockedUntil`); o greșeală de filtru (`scope`) ar număra monitorizarea în cotă | zero: `aiUsageService.js` nu îl vede |
| Model AI, rol, eșecuri facturabile, credite calculate, durată | lipsesc (ar trebui codate în `scope`/`subjectId`, max. 16/64 caractere) | coloane dedicate |
| Depășiri de limite / cereri taxabile în asistentul gratuit | nu | da (categorii `limit` / `guard`) |
| Tip contoare | `Int` (cost max. ~2.147 USD pe rând) | `BIGINT` pentru tokeni, cost, durată |
| Scriere | 1 `createMany` + 2 `updateMany` **per apel AI** | 1 `INSERT ... ON CONFLICT` **la 15 s**, doar dacă a fost activitate |
| Disponibil fără migrație | doar dacă migrația din 2026-10-19 e aplicată (pe DEV nu era) | nu: necesită migrația de mai jos |

### 11.2 Monitorizarea persistentă - `services/ai/aiUsageStore.js`
- Evenimentele se adună în memorie pe cheia (zi București, funcționalitate, model, rol, utilizator). La fiecare 15 s,
  **doar dacă a existat activitate**, se scrie totul cu o singură instrucțiune
  `INSERT ... ON CONFLICT (cheia primară) DO UPDATE SET x = x + EXCLUDED.x` (blocuri de 100 de rânduri).
- **Scrieri simultane / mai multe instanțe:** incrementarea e atomică în Postgres; două instanțe care scriu aceeași
  cheie în același timp se adună corect. **Dubluri:** imposibile, cheia primară e cheia de agregare.
  Verificat pe un Postgres 17 temporar: 2 „instanțe” x 5 runde x 4 scrieri simultane -> totaluri exacte, 4 rânduri.
- **Restart / deploy Render:** la `SIGTERM` se face o ultimă scriere (max. 3 s), pornită în paralel cu închiderea
  serverului. Pierdere maximă la o cădere bruscă (fără `SIGTERM`): ultimele ~15 s.
- **Eroare de bază de date:** rândurile revin în tampon, reîncercare cu pauză crescătoare (30 s ... 5 min).
  **Fără tabel:** persistența se oprește singură, reverificare la 10 min; raportul Admin folosește memoria procesului.
- **Neon:** maximum 4 scrieri/minut per instanță și numai cu activitate AI -> compute-ul poate intra în repaus.
  Raportul Admin folosește indexul `(subjectId, day)` (verificat cu `EXPLAIN`). Volum estimat: ~100 de rânduri
  agregate/zi + 1 rând per (utilizator activ, funcționalitate, model)/zi -> sub 1 MB/lună la traficul actual.
- **Memorie Render:** tamponul e plafonat la 5.000 de chei (peste plafon evenimentele se numără ca „nesalvate”,
  vizibil în Admin); rândurile din memorie se păstrează 40 de zile; per utilizator, max. 2.000 de rânduri.
- `AI_USAGE_MONITOR`: `auto` (implicit; scrie dacă tabelul există), `db` (la fel), `memory` (doar proces),
  `log` (memorie + o linie JSON per apel), `off`.

### 11.3 Migrația propusă - `prisma/migrations/20261210120000_ai_usage_stats_and_config` (**NEaplicată**)
Doar două tabele **noi**; nu modifică și nu blochează niciun tabel existent; fără FK.
- `AiUsageStat`: `day` VARCHAR(10), `feature` VARCHAR(48), `category` VARCHAR(24), `aiModel` VARCHAR(48),
  `role` VARCHAR(16), `subjectId` VARCHAR(64) (`''` = agregat), contoare `requests`, `failures`,
  `billableFailures`, `shadowCredits` (INT), `inputTokens`, `outputTokens`, `costMicroUsd`, `durationMs` (BIGINT),
  `updatedAt`. PK (`day`, `feature`, `aiModel`, `role`, `subjectId`), index (`subjectId`, `day`).
- `AiConfigRevision`: `id` SERIAL, `config` JSONB, `createdAt`, `createdByUserId`, `note`. Append-only.
- Modelele sunt și în `schema.prisma` (`prisma validate` OK; SQL-ul generat de Prisma e identic cu migrația).
  Codul folosește SQL brut, deci nu cere `prisma generate`.
- Impact la aplicare: `CREATE TABLE` pe tabele noi, instant, fără lock pe tabele existente. Ordinea la deploy:
  migrația oricând înainte sau după backend (fără tabel, codul doar rămâne în memorie).
- Date personale: doar id-ul intern al utilizatorului (fără IP, email sau conținut). Numele afișate în Admin se citesc
  la cerere din `Vendor` / `User`.

### 11.4 Configurarea din Admin - `services/ai/aiSettings.js`
- Configurabil fără deploy: creditele lunare pe abonament (20 / 100 / 300), prețul în credite al fiecărei acțiuni
  a furnizorului (la grupare: credite la fiecare 4 fotografii), oprirea individuală a funcționalităților
  (furnizor / cumpărător / influencer / asistent; **nu** moderarea și verificările interne), modul și pragurile
  limitelor anti-abuz, pragurile de alertă de cost (zilnic 10 USD, lunar 150 USD implicit; 0 = oprit).
- Valorile de bază: cod + variabile de mediu. Ultima revizie din `AiConfigRevision` conține doar ce a fost schimbat;
  la citire e re-validată (o cheie dispărută din cod e ignorată).
- Citire sincronă din cache (fără interogare pe drumul apelului AI), reîmprospătare la 30 s -> o modificare ajunge
  pe toate instanțele în cel mult 30 s. Salvarea cere revizia văzută: două salvări simultane -> una reușește, cealaltă
  primește „conflict” (verificat pe Postgres).
- Efecte imediate: oprirea unei funcționalități (503 `ai_feature_disabled` înaintea oricărui apel AI, pe ruta cea mai
  specifică; în copilot, acțiunea în cont răspunde „oprită temporar”), limitele anti-abuz (prag și mod citite la
  fiecare cerere), pragurile de alertă, prețul folosit pentru creditele calculate și pentru confirmare (o confirmare
  emisă la prețul vechi devine invalidă: `price_changed`). Creditele lunare pe abonament nu au efect până la portofel.
- API: `GET/PUT /api/admin/ai-usage/settings` (doar ADMIN, cu istoric).

### 11.5 Asistentul gratuit și acțiunile taxabile
- Clasificare deterministă pe server, fără AI (`services/ai/freeAssistantGuard.js`): întrebările („cum scriu o
  descriere bună?”, „unde găsesc comenzile?”) rămân `info`; cererile directe de generare („scrie-mi o descriere”,
  „generează titluri”, „rescrie textul”) și de analiză („analizează poza produsului”) sunt recunoscute.
- Azi sunt **doar numărate** (Admin: „Cereri taxabile în asistentul gratuit”), răspunsul rămâne cel de azi.
  Blocarea / redirecționarea spre acțiunea taxabilă există în cod, dar nu se poate porni înainte de portofel
  (`FREE_ASSISTANT_ENFORCEMENT_AVAILABLE = false`). În copilot verificarea e doar de numărare, pentru că acțiunile
  în cont trec deja prin `assistant_platform_action` (contorizată).
- Fără ocolire: clasificarea și creditele sunt pe server; clientul nu poate declara o cerere „gratuită” și nici
  „confirmată” (jetonul HMAC e legat de utilizator, mesaj, acțiune și preț).
- Interfața de confirmare în asistentul furnizorului: cardul „Acțiune AI cu cost: N credite” cu Confirmă / Anulează
  (`VendorAIAssistant/components/CreditConfirmationCard.jsx`, `creditConfirmationView.js`). Apare doar când serverul
  răspunde `credit_confirmation` - azi niciodată (`AI_CREDITS_CONFIRM_ACTIONS` nesetat).

### 11.6 Interfața Admin - `/admin/ai-usage` („Consum AI”, în meniul Admin și în drawer, la „Sistem”)
- Mențiunea permanentă: costurile sunt estimate din tokenii raportați de OpenAI și prețurile de listă, nu facturi.
- Filtre: Azi / 7 zile / 30 de zile / luna curentă / 90 de zile / interval; categorie, rol, funcționalitate.
- Indicatori: cost estimat azi, ultimele 7 zile, luna curentă; pentru perioadă: cost total, apeluri, tokeni
  (intrare / ieșire), eșecuri (și câte pot fi facturate), asistentul gratuit, moderare și operațiuni interne,
  depășiri ale limitelor anti-abuz, cereri taxabile în asistentul gratuit, credite calculate.
- Grafic: cost estimat pe zile (cu valori la hover și tabel), bare pe categorie și pe model, tabele pe funcționalitate,
  furnizori (top 50, cu numele magazinului), cumpărători (top 50), limite depășite, ultimele eșecuri.
- Statusul protecțiilor: salvarea statisticilor, limite, debitare (neactivată), confirmare (oprită), configurare,
  funcționalități oprite, apeluri în desfășurare (acum / maxim), alerte de cost.
- Tab „Configurare”: §11.4, cu istoric al reviziilor. Pe mobil: o coloană, tabelele devin carduri (`AdminArea`).

## 12. Protecții și performanță - propuneri (neaplicate; schimbă comportamentul, cer aprobare)

Situația actuală (inventar 2026-12-10): în afară de „Găsește produse cu AI” (colecții) și verificarea fotografiilor la
personalizare, apelurile AI **nu** au `max_output_tokens`, timeout propriu sau `maxRetries` explicit -> se aplică
valorile SDK-ului (timeout 10 min, 2 reîncercări). Monitorizarea arată acum durata medie și apelurile simultane, ca
pragurile de mai jos să fie alese pe date reale.

| Funcționalitate | Timeout propus | Reîncercări | `max_output_tokens` propus | Motiv |
|---|---|---|---|---|
| Asistent (clasificare, ghid, conversație) | 20 s | 1 | 800 (clasificare 300) | răspuns scurt, utilizator în așteptare |
| Acțiune în cont (copilot) | 25 s | 0 (după debitare: 0) | 1.200 | evită dubla facturare / dubla acțiune |
| Analiză produs din fotografii, grupare | 60 s | 0 | 2.500 | răspuns JSON mare, imagini |
| Calculator de preț, costuri din fotografie, comenzi | 30 s | 1 | 1.500 | |
| Îmbunătățire imagine (oprită azi) | 120 s | 0 | - | cost mare per apel |
| Căutări cumpărători, cerere client | 15 s | 1 | 600 | pagină publică |
| Moderare / verificare la publicare | 30 s | 2 (cu pauză) | 800 | trebuie să reușească; rulează în coadă |

- **Reîncercări controlate:** doar pentru erori fără facturare sigură (429, 5xx, conexiune), cu pauză exponențială și
  doar unde rezultatul e idempotent. Pentru acțiunile cu credite: 0 reîncercări automate; utilizatorul reîncearcă,
  iar creditul se restituie dacă OpenAI a refuzat cererea (4xx).
- **Plafoane de tokeni:** valorile din tabel sunt de ~2x lungimea răspunsurilor normale actuale, deci nu taie
  răspunsurile obișnuite. Se setează doar după ce monitorizarea confirmă lungimea reală (`outputTokens` per
  funcționalitate în Admin). Calitatea răspunsurilor nu se schimbă arbitrar: modelul și promptul rămân.
- **Apeluri simultane:** propunere de semafor per proces (ex. max. 6 apeluri AI simultane în total, 2 pentru imagini,
  1 per furnizor pentru analiza de produs), cu coadă scurtă (10 s) și răspuns 503 clar peste ea. Azi Admin vede
  „apeluri în desfășurare” și maximul de la pornire, ca pragul să fie ales pe date.
- **Alerte de cost:** implementate (jurnal `[ai-cost-alert]` o dată pe zi / lună + afișare în Admin). Propus în plus:
  email către Admin și incident în „Incidente”, plus o „siguranță” opțională: peste un prag lunar dur, oprirea
  automată a funcționalităților non-esențiale (căutări publice, conversație generală), niciodată moderarea.
- **Memorie Render (512 MB):** monitorizarea e plafonată (tampon 5.000 de chei, 2.000 de rânduri per utilizator,
  200 de evenimente recente, 40 de zile). Riscuri existente, nelegate de monitorizare: imaginile trimise la AI în
  base64 (analiză produs, grupare, căutare după fotografie) - propunere: limită de dimensiune și număr per cerere
  înainte de codare și max. 1-2 cereri cu imagini simultan per proces (semaforul de mai sus).

## 13. Ce rămâne pentru portofelul de credite

1. Migrația portofelului (§3.1: sold, alocări lunare, mișcări cu cheie de idempotență), cu aprobare.
2. Alocarea lunară din abonament, citind creditele din configurarea Admin (§11.4) - fără deploy la schimbarea lor.
3. Rezervare atomică înainte de apel, confirmare după succes, restituire la refuzul OpenAI (4xx); jetonul de confirmare
   devine de unică folosință prin cheia de idempotență a debitării.
4. `AI_CREDITS_MODE=enforce` real (azi coercit la `shadow`), `FREE_ASSISTANT_ENFORCEMENT_AVAILABLE`, pornirea
   `AI_CREDITS_CONFIRM_ACTIONS`.
5. Interfața furnizorului: soldul, istoricul consumului, confirmarea înainte de acțiunile din editor (nu doar din
   asistent), pachete suplimentare (Stripe - etapă separată, cu aprobare).
6. Timeouturile, reîncercările și plafoanele din §12 pe acțiunile cu credite, înainte de debitare.
7. Raport Admin pe credite (alocate / consumate / restituite) peste `AiUsageStat`.

## 14. Soldul insuficient: operațiunea începută se finalizează (decizie 2026-12-10, implementată local, INACTIVĂ)

Prioritatea e experiența furnizorului: o operațiune AI nu se întrerupe din cauza epuizării creditelor.

### 14.1 Reguli (`services/ai/aiCreditWalletRules.js`, funcții pure, testate)
- **Început:** o operațiune taxabilă poate începe dacă furnizorul are credite disponibile (> 0). Dacă soldul nu acoperă
  tot costul, operațiunea e permisă și se finalizează integral.
- **Finalizare (succes):** se debitează costul întreg - întâi creditele lunare, apoi cele cumpărate; diferența devine
  **deficit intern de credite**, înregistrat separat. Nu e datorie financiară, nu există plată automată.
- **Eșec:** nimic debitat (furnizorul nu plătește credite pentru un rezultat neprimit).
- **Afișare:** furnizorul vede minimum 0 credite disponibile, niciodată valori negative; deficitul e vizibil doar în Admin.
- **Informare după operațiune** (doar când creditele s-au epuizat): „Operațiunea s-a finalizat. Ai folosit toate creditele
  AI disponibile. Poți cumpăra credite suplimentare oricând; întrebările către asistent și funcțiile manuale rămân
  disponibile.” Fără sume negative și fără cuvântul „datorie”.
- **Cumpărare voluntară:** deficitul se compensează întâi din creditele cumpărate. Înainte de confirmare se afișează
  transparent: „Pachetul are 50 credite AI. 3 credite AI acoperă creditele folosite peste sold la ultima operațiune,
  deci vor deveni disponibile 47 credite AI.” (`quotePurchase` / `purchaseQuoteText`).
- **Alocarea lunară** se acordă întreagă (20 / 100 / 300 sau valorile din Admin); deficitul NU o diminuează și rămâne
  până la o cumpărare. Creditele lunare nefolosite expiră la alocarea următoare; cele cumpărate nu expiră.
- **Ce rămâne disponibil mereu:** asistentul gratuit pentru întrebări, toate funcțiile manuale, adăugarea și editarea
  produselor. Dacă o operațiune nouă nu poate începe, mesajul o spune clar, iar fotografiile, ciornele și informațiile
  rămân neatinse (refuzul vine ÎNAINTE de orice apel AI și nu modifică nimic din ce e salvat).

### 14.2 Protecția împotriva deficitului necontrolat
- Rândul portofelului e blocat în tranzacție (`SELECT ... FOR UPDATE`) la începutul și la finalizarea fiecărei
  operațiuni: două cereri simultane nu pot folosi același sold.
- Creditele operațiunilor în desfășurare sunt **rezervate**; o operațiune nouă vede doar soldul liber.
- **O singură operațiune neacoperită integral odată** per furnizor; cât timp rulează, alte operațiuni pornesc doar dacă
  sunt acoperite integral de soldul liber.
- Plafoane configurabile din Admin: deficit maxim per furnizor (implicit 50 credite), operațiuni AI simultane per
  furnizor (3), durata maximă a unei rezervări (15 min; o rezervare expirată nu mai blochează alte operațiuni).
- Idempotență: rezervarea are cheie unică; finalizarea și eliberarea nu se pot aplica de două ori; o plată (`reference`)
  și o alocare lunară (perioada) nu se pot înregistra de două ori (index unic).
- Verificat pe Postgres 17 temporar (test opțional permanent `aiCreditWallet.pg.test.js`): 10 operațiuni pornite
  simultan cu sold 3 și cost 2 -> doar 2 încep, deficit 1, sold afișat 0; aceeași plată trimisă de două ori simultan ->
  compensată o singură dată.

### 14.3 Migrația propusă - `prisma/migrations/20261211120000_ai_credit_wallet` (**NEaplicată**)
Doar tabele noi, fără FK, fără lock pe tabele existente:
- `AiCreditWallet` (`vendorId` PK, `monthlyCredits`, `purchasedCredits`, `deficitCredits`, `monthlyPeriod`, `planCode`,
  date) + `CHECK` >= 0 pe solduri (nereprezentat în Prisma, nu produce drift) + index pe `deficitCredits`.
- `AiCreditReservation` (operațiunile începute: credite, acoperite, `overdraft`, `status` active / committed / released,
  `idempotencyKey` unic, `expiresAt`, credite debitate și deficit rezultat).
- `AiCreditLedger` (istoric append-only: alocare lunară, expirare lunară, consum, deficit, pachet, compensare, ajustare
  Admin; soldurile după fiecare mișcare; unic pe furnizor + tip + referință).
Modelele sunt în `schema.prisma` (validă; SQL-ul generat de Prisma e identic cu migrația, plus constrângerea `CHECK`).

### 14.4 Ce e activ și ce nu
- **Inactiv:** `AI_CREDIT_DEBIT_AVAILABLE = false`; `beginMeteredOperation()` nu atinge baza și nu blochează nimic;
  nicio rută nu folosește portofelul. Stripe neatins (`purchase()` va fi apelat doar după plata confirmată, în etapa Stripe).
- **Admin, tab „Credite”** în „Consum AI”: furnizorii cu deficit (deficit, credite disponibile, abonament), totalul,
  protecțiile active și istoricul deficitelor / compensărilor / pachetelor (filtrabil, inclusiv tot istoricul).
  Fără tabel: mesaj clar, fără erori. Limitele portofelului se editează în „Configurare”.
- **Rămâne pentru lansare:** integrarea `reserve / commit / release` în rutele taxabile (fără a schimba fluxul de adăugare
  a produselor), alocarea lunară programată, interfața furnizorului (sold, informarea de după operațiune, confirmarea
  achiziției cu `purchaseQuoteText`), pachetele Stripe.

## 15. Portofel etapa 2: alocare lunară, interfața furnizorului, pachete, bonus, mecanism centralizat (2026-12-10, local)

Direcția și regula de finalizare a operațiunilor începute: **aprobate** de user (2026-12-10).

### 15.1 Migrații (verificat pe DEV 2026-12-10, doar citire)
- DEV: 207/207 migrații aplicate, inclusiv 20261210120000 și 20261211120000 (aplicate de user la 05:43 UTC); niciuna
  eșuată sau în așteptare.
- Nouă, **NEaplicată**: `20261212120000_ai_credit_bonus_packs` - `AiCreditWallet` + `bonusCredits`, `monthlyAllowance`
  (completat pentru portofelele existente din alocarea perioadei lor), CHECK >= 0 refăcut; `AiCreditLedger` + `bonusAfter`,
  `note`; tabel nou `AiCreditPack` (CHECK credite > 0, preț >= 0). Verificată pe Postgres temporar peste portofele existente.

### 15.2 Deficit maxim: 10 credite (implicit, modificabil din Admin)
- Cel mai scump cost fix din registru e 5 credite: cu 1 credit rămas, deficitul unei operațiuni obișnuite e cel mult 4.
- Gruparea fotografiilor (1 credit / 4 fotografii): cu 1 credit se pot începe până la 44 de fotografii (11 credite).
  Peste, operațiunea e refuzată **înainte să înceapă** cu mesaj clar („necesită X, soldul acoperă Y; alege mai puține
  fotografii, continuă manual sau cumpără credite”), deci nimic nu se întrerupe și nimic nu se pierde.
- Finalizarea nu e refuzată niciodată. Garanție nouă: deficitul **nu depășește niciodată plafonul**; ce ar trece peste
  (ex. finalizare după expirarea rezervării, plafon micșorat între timp) e iertat și înregistrat ca `deficit_waived`.
- Rezervări expirate (15 min implicit): nu mai țin credite; o operațiune terminată după expirare se debitează totuși
  (furnizorul a primit rezultatul), cu deficitul plafonat. Rezervările abandonate (server oprit) expiră nedebitate.
- Peste granița lunii: creditele lunare ținute de o operațiune începută în luna veche se reportează (`monthly_carry`),
  deci alocarea lunii noi nu e consumată de ea.

### 15.3 Alocarea lunară (Europe/Bucharest)
- Perioada = luna calendaristică în ora României (1 ianuarie 00:30 ora României = ianuarie). Idempotentă: `monthlyPeriod`
  pe portofel + index unic în istoric.
- Momente: la prima folosire din lună (vedere sold, rezervare) + o trecere programată la pornire și orar, care nu mai
  atinge baza după ce luna e completă (Neon poate adormi). Fără tabele/coloane, se oprește la prima eroare.
- Furnizor nou: alocarea întreagă a planului (Basic 20) la prima folosire, fără proratare.
- Existenți: la prima folosire / trecerea din lună. Plan efectiv = `services/effectivePlan.js` (sursa unică:
  grace 3 zile, anulat-la-final-de-perioadă păstrează planul până la endAt; plan necunoscut -> Basic).
- Upgrade / reactivare / mărire din Admin: se acordă **doar diferența** față de cea mai mare alocare deja acordată în
  lună (`monthly_topup`). Downgrade / anulare / micșorare: nimic retras; noua valoare de luna viitoare.
  Anulare + reactivare în aceeași lună: fără a doua alocare.
- Recuperare după oprire: contează doar luna curentă (lunarele nu se cumulează); prima folosire sau trecerea o acordă.

### 15.4 Furnizor: „Creditele tale AI” (dashboard `#credite-ai`) + asistent
- Sold total (minimum 0), lunare rămase (din alocare), cumpărate, bonus, data următoarei alocări, istoricul (consum pe
  operațiune + credite primite; fără deficit, compensări sau motive interne), „Adaugă credite AI”, asistentul gratuit.
- Asistent: „Credite AI: N · întrebările sunt gratuite · detalii” sub titlu (reîmprospătat după răspunsuri).
- „Adaugă credite AI”: pachetele active, cu prețul și numărul **efectiv** de credite disponibile după cumpărare
  (inclusiv textul transparent când o parte acoperă creditele folosite peste sold). „Continuă la plată” dezactivat:
  `AI_CREDIT_PURCHASE_AVAILABLE = false`, `POST /purchase` -> 503. Stripe/SmartBill neatinse.
- Vizibilitate: `AI_CREDIT_WALLET_UI` (implicit: local da, pe serverele publicate nu) - altfel secțiunile nu apar.

### 15.5 Admin („Consum AI” -> „Credite”)
- Credite bonus: căutare furnizor (nume / email / ID), portofelul complet (inclusiv deficit), credite 1-10.000, motiv
  obligatoriu (5-300 caractere), idempotent pe cerere (dublu-click nu dublează), istoricul bonusurilor.
  **De ce găleată separată:** bonusul nu poate sta în „lunare” (ar expira) și nici în „cumpărate” (deficitul se
  compensează exclusiv din cumpărări; un bonus acolo l-ar compensa). Consumul: lunare -> bonus -> cumpărate.
- Pachete: denumire, credite, preț (lei, salvat în bani), ordine, activ/inactiv; create **inactive**.
- Istoricul (filtrabil): deficite, iertări peste plafon, compensări, pachete, bonusuri (cu motiv), alocări, diferențe.

### 15.6 Mecanismul centralizat (`services/ai/aiMeteredOperation.js`)
- `run({ vendorId, feature, input, idempotencyKey, operation })` și `middleware(feature, { input, vendorId })`:
  rezervare -> operațiune -> debitare la succes / restituire la eșec; refuz (409 `ai_credits_unavailable`) **înainte**
  de orice apel AI.
- Cost **per operațiune a furnizorului** (`creditCostFor` + prețurile din Admin), o singură dată: apelurile OpenAI
  interne și operațiunile taxabile imbricate (AsyncLocalStorage) nu se mai taxează; asistentul gratuit nu e taxabil.
- Debitarea: `AI_CREDIT_DEBIT=on` doar local; **imposibilă** pe serverele publicate (NODE_ENV=production / Render /
  Vercel). Nicio rută nu e conectată încă (fluxul de adăugare a produselor neatins).

### 15.7 Rămâne
- Aplicarea migrației 20261212120000 (de către user), conectarea rutelor taxabile la `middleware` / `run`, plata
  pachetelor (Stripe + factură), activarea în producție (cod aprobat).

## 16. Finalizarea etapei: afișare din Admin, test PG, migrații, controlul activării (2026-12-11, local)

### 16.1 Creditele din planurile tarifare vin din Admin
- `GET /api/vendor/ai-credits/plan-allowances` -> `{ planMonthlyCredits: { basic, pro, business }, source }`, din
  configurarea efectivă (`aiSettings`, aceeași sursă ca alocarea lunară). Utilizator autentificat (orice rol, deci și
  în onboarding), independent de `AI_CREDIT_WALLET_UI`. Prima cerere după pornire așteaptă citirea configurării.
- Frontend: `features/aiCredits/planAiCredits.js` + `usePlanAiCredits.js` (un răspuns reutilizat 30 s). Folosit în:
  onboarding pasul planurilor și „Servicii și abonamente” (`OnBoardingServices`, ambele moduri), pagina de abonament
  (`VendorSubscriptionPlans`: carduri + rândul „Credite AI gratuite lunar” din tabelul de comparație, marcat
  `key: "aiMonthlyCredits"`). `PROPOSED_AI_CREDITS` (20 / 100 / 300) rămâne doar valoarea implicită afișată până la
  răspuns sau dacă cererea eșuează.
- O modificare din Admin apare în cel mult ~30 s (cache-ul `aiSettings` pe server + cache-ul paginii).

### 16.2 Testul PG al portofelului pe schema completă
- Cauza: fixture-ul testului (`INSERT INTO "Vendor" ("id")`) încălca NOT NULL pe `displayName` (23502) - eroarea apărea
  **înainte** de apelul portofelului. Problemă a testului, nu a implementării.
- Remediere (doar test): `insertTestVendor` completează coloanele obligatorii ale tabelului `Vendor` existent; furnizorii
  de test și portofelele lor se șterg la final. Rezultat: 6/6 pe schema completă (198 tabele) și 6/6 pe baza goală;
  trecerea lunară rulează corect peste furnizori reali (`SELECT ... FROM "Vendor" LEFT JOIN "AiCreditWallet"`).

### 16.3 Migrații: conexiunea directă Neon
- Vezi `docs/migratii-neon-conexiune-directa.md` (de ce pooler-ul lasă blocări advisory orfane, cum se rulează pe
  hostul direct fără a modifica `.env`, verificarea blocării; nimic nu se închide automat).

### 16.4 Controlul activării viitoare (verificat, `aiCreditActivation.test.js`)
- Comutator global: `AI_CREDIT_DEBIT=on` doar local; pe serverele publicate activarea cere o modificare de cod aprobată.
- Asistentul gratuit: funcționalitățile `assistant_*` (întrebări) nu sunt taxabile; `creditCostFor` dă 0 pentru tot ce
  nu e acțiune a furnizorului chiar cu un preț forțat, iar Admin nu poate pune preț pe asistent / moderare
  (`not_metered`). Ruta copilotului e atribuită `assistant_classify` -> un middleware montat pe ea nu taxează nimic.
- Operațiunile manuale: rutele taxabile sunt doar cele AI dedicate (`/api/ai/*`, `/api/vendor/collections/:id/ai-suggest`);
  formularul de produs, comenzile, mesageria, setările nu sunt taxabile. Fără credite, refuzul (409) vine înainte de
  apelul AI și nu atinge datele introduse.
- Control pe funcționalitate: prețul 0 din Admin face acțiunea gratuită fără citiri din portofel; oprirea din Admin
  (`featureEnabled`) rămâne separată (503).
- Portofel indisponibil: `middleware` și (de acum) `run` lasă operațiunea să continue nedebitată, nu o blochează.
- Paza „neconectat”: testul eșuează dacă vreun fișier din `src/` sau `server.js` importă / apelează mecanismul.
- La conectare (cu aprobare): acțiunea din asistent (`assistant_platform_action`) se taxează cu `run()` **în**
  `copilotRouter`, după confirmare - NU cu `middleware` pe ruta `/api/assistant/copilot/ask` (aceeași rută servește și
  întrebările gratuite). Rutele `/api/ai/*` pot folosi `middleware`.
- Recomandări înainte de activare (neimplementate): debitarea să ceară și portofelul vizibil (azi comutatoarele sunt
  independente - debit fără afișare ar fi posibil local); o listă de funcționalități activate treptat / furnizori pilot.
