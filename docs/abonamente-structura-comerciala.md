# Abonamente: structura comercială Basic / Pro / Business

Stare la 2026-12-09. Documentul descrie DOAR prezentarea comercială. Nu activează nimic: limitele efective,
seed-ul, Stripe, comisioanele, eligibilitatea promoției și baza de date sunt neschimbate.
Domeniile incluse sunt descrise separat, în `abonamente-domenii.md`.

Sursa unică a textelor: `frontend/src/pages/Vendor/Subscription/subscriptionPlansContent.js`,
afișată de `PlanCard.jsx` în Setări -> Abonament, în pasul 3 al înregistrării (`/onboarding`)
și în pasul 3 al explorării (`/vendor/servicii-si-abonamente`). Testele: `subscriptionView.test.js`.

## 1. Limite propuse (ÎN ANALIZĂ, neaplicate)

| | Basic | Pro | Business |
|---|---|---|---|
| Produse | 50 | 150 (înainte: 250) | nelimitate |
| Magazine | 1 | 1 | maximum 3 |

- Variantele unui produs nu se numără ca produse separate. Este în acord cu codul actual:
  limita din `checkProductLimitForService` (`backend/src/controllers/productController.js`) numără înregistrările
  `Product`, nu `ProductVariant`. Atenție: limita se numără azi pe magazin, nu pe furnizor.
- Azi toate planurile au `meta.limits` -1 (nelimitat). Produsele și magazinele existente nu sunt afectate.
- Aplicarea cere aprobare separată: `meta.limits` în `backend/src/config/subscriptionPlans.js`, seed,
  regula pentru furnizorii peste limită (fără ștergere sau ascundere de produse/magazine).

## 2. Credite AI (ÎN PREGĂTIRE)

| | Basic | Pro | Business |
|---|---|---|---|
| Credite AI gratuite lunar | 20 | 100 | 300 |
| Credite AI suplimentare, la cerere | da | da | da |

Fiecare card afișează creditele planului, posibilitatea de a cumpăra credite suplimentare și mențiunea
„Sistemul de credite AI este în pregătire”. Portofelul de credite nu există; AI-ul nu e limitat pe plan.

## 3. Beneficii comune, în fiecare card

| Beneficiu | Stare reală |
|---|---|
| Gestionarea comenzilor și stocurilor | disponibil |
| Asistent AI gratuit pentru întrebări și utilizarea platformei. | disponibil; gratuit în toate planurile, doar pentru întrebări și ajutor (decizia din 2026-12-09, vezi `credite-ai-analiza.md` §0) |
| Curierat integrat (transportul se plătește separat) | în pregătire: emiterea AWB reală e oprită (`COURIER_AWB_LIVE_ENABLED`) |
| Facturare automată | în pregătire: azi factura se emite din comandă, cu date precompletate |

Apar și în tabelul „Compară toate beneficiile”.

## 4. Oferta Pro

În cardul Pro, caseta evidențiată „Ofertă de lansare”: 99 lei/lună în primul an, apoi 149 lei/lună,
locuri limitate, conform condițiilor promoției. Când serverul confirmă că furnizorul e eligibil, prețul
principal devine 99 lei și caseta arată perioada ofertei. Condițiile și eligibilitatea rămân cele din backend
(`LAUNCH_OFFER`: Pro, lunar, 9900 bani, 12 luni, maximum 20 de furnizori); testul compară textele cu ele.

## 5. Structura cardului

1. Nume, descriere, preț (și oferta, la Pro), comisioane.
2. „Incluse acum”: doar beneficiile disponibile (bifă).
3. „Limite propuse” cu o singură etichetă „În analiză” și nota despre variante.
4. Creditele AI ale planului.
5. „În pregătire”: toate beneficiile neimplementate, sub un singur subtitlu (fără etichetă după fiecare rând).

Niciun beneficiu neimplementat nu apare în lista „Incluse acum”. Cardurile au aceeași înălțime pe desktop
și încap în ecran pe mobil (verificat în browser).
