# Formular produs simplificat + pregătirea editării profesionale a imaginilor (2026-12-22)

Stare: local, necomis. Fără migrații. Fără apeluri AI reale.

## 1. Ce s-a schimbat în formular

- **Același editor pentru adăugare și editare**: ProductModal (magazin), pagina produsului (`ProductDetails`), „Modificări solicitate”, editorul Admin.
- **„Informații suplimentare” (pliabil)**: materiale, tehnică, culoare, stil, ocazii, dimensiuni, îngrijire, note. Valorile existente se încarcă și rămân în formular. Când verificarea de publicare trimite la un câmp de acolo, secțiunea se deschide singură.
- **Rămân vizibile**: fotografii, titlu, categorii (principală + suplimentare + categoriile magazinului), descriere, GPSR (pasul Detalii), mod de vânzare, preț, disponibilitate, variante, personalizare (pasul Comandă).
- **Categorii**: neschimbate. Categoriile suplimentare au deja etichete, căutare și adăugare/eliminare individuală. Categoriile proprii ale magazinului rămân separate de cele Artfest.

## 2. Protecția produselor existente

- La editare se trimit **doar câmpurile modificate**: `utils/productEditPayload.js`, aceeași regulă ca editarea Smart Listing.
- Câmpurile validate împreună pleacă împreună: disponibilitatea, configurația de comandă, GPSR, video și profilul coletului.
- Salvare fără modificări = **nicio scriere** (produsul se recitește).
- `PUT /api/vendors/products/:id` este parțial: ce lipsește din cerere rămâne neschimbat.
- Pagina produsului avea o mapare proprie. Aceasta omitea GPSR, coletul și video, iar completarea lor de acolo nu se salva. Acum folosește maparea comună `productFormFromApi`.
- Schema veche `{ fields: [...] }` e citită corect, nu mai apare goală.
- Comenzile istorice păstrează snapshot-ul variantei (`variantIdSnapshot`, opțiunile alese). Editarea nu șterge rânduri `ProductVariant`.

## 3. „Vezi cum vede clientul” + încercarea comenzii

- Butonul rămâne. În previzualizare, furnizorul alege variantele, completează personalizarea (fotografia e doar simulată, nu se încarcă) și cantitatea.
- Prețul afișat instant vine din `resolveVariantPricing`, aceeași funcție ca în coș.
- „Verifică dacă se poate adăuga în coș” → `POST /api/vendors/products/order-simulation`. Este doar citire. Serviciul `services/productOrderSimulation.js` compune regulile reale:
  - `resolveVariantPricing` + prețuri pe combinații;
  - `validateCustomization`;
  - `productIsPublicAvailable` / `getStockLimit`;
  - `variantCartAllowance`.
- Problemele de configurare (ex. variantă obligatorie fără valori, stoc 0, preț 0) au „Mergi la câmp”.

## 4. Admin – variante și personalizare

Cauzele găsite:
1. Fereastra „Vrei să configurezi manual?” întrerupea orice primă acțiune, inclusiv pe configurațiile existente.
2. Editorul Admin nu arăta fotografiile și nici solicitarea furnizorului; Adminul trebuia să comute între ferestre.
3. Nu exista o verificare a rezultatului ca un client.

Ce s-a schimbat:
- Rezumatul produsului afișează fotografii, mesajul furnizorului și starea solicitării. „Marchează solicitarea ca rezolvată” folosește mecanismul existent `review-request/resolve`.
- Modificarea configurației existente e directă (`skipManualPrompt`). Pentru furnizori, întrebarea apare doar la o configurație pornită de la zero.
- Simularea Admin: `POST /api/admin/products/:id/order-simulation`, cu prețul salvat.

**Decizie deschisă:** prețul rămâne needitabil din Admin (decizia din 2026-10-23). Cererea nouă menționează modificarea prețurilor variantelor de către Admin. Nu am schimbat regula fără confirmare.

Stocul pe variante (`ProductVariant`) se editează în continuare din inventarul furnizorului.

## 5. Confirmarea per produs → regulile generale de publicare (DOAR plan)

Confirmarea repetată la fiecare produs este declarația **GPSR** (`GpsrConfirmation`, `ProductGpsrDeclaration`, versionată). Nu există o bifă GDPR separată.

Planul propus:
1. Versiune nouă a declarației de produse din `VendorGateModal` (aceeași bifă și același modal de la prima adăugare). Ar include drepturile asupra imaginilor, datele personale, imaginile cu minori și conținutul generat cu AI. Textul juridic e revizuit separat.
2. Comutator nou, oprit implicit, care face ca o acceptare a acestei versiuni să înlocuiască bifa per produs. Serverul ar înregistra declarația per produs cu sursa „reguli de publicare” + versiunea acceptată, deci istoricul și amprentele rămân.
3. Fără acceptarea noii versiuni, bifa per produs rămâne obligatorie.

Nimic din plan nu e implementat: documentele active nu se modifică în această etapă.

## 6. AI în formular

- Completarea manuală rămâne gratuită.
- În fereastra „Completează automat cu AI” apare costul în credite înaintea pornirii (`AiCreditCostNote`, tariful din Admin, `product_analyze`). Mesajul apare doar cu portofelul activ.
- Analiza pornește doar la apăsarea butonului.
- Verificarea AI de la publicare (`product_publish_check`, internă, gratuită) rulează automat pe pasul „Publicare”, ca înainte. Am lăsat-o neschimbată.

## 7. Editarea profesională a imaginilor – analiză (fără apeluri reale)

### Ce există
- `POST /api/ai/product-image-enhance` (`images.edit`, `gpt-image-1`) + butoanele ✨ din ProductImagesSection.
- Generarea imaginilor homepage din Admin.
- Tariful actual: `product_image_enhance` = 5 credite.
- Ambele căi sunt oprite prin `AI_IMAGE_EDITING_ENABLED` (backend 503, frontend dezactivat).

### De ce e oprită
`gpt-image-1` a fost retras de OpenAI pe **23.10.2026**. Codul încă îl cere.

### Modele actuale
Conform documentației OpenAI (developers.openai.com, citită 22.12.2026):

| Model | Stare |
|---|---|
| `gpt-image-2.6-sunburst` | detaliu, recomandat pentru produse |
| `gpt-image-2.6-flare` | rapid, pentru iterații |
| `gpt-image-2.5-*` | disponibil |
| `gpt-image-2` | retras pe 10.02.2027 (nu se recomandă) |
| `gpt-image-1.5`, `gpt-image-1-mini` | retrase pe 01.12.2026 |

### Funcții utile
Toate prin `/v1/images/edits` sau unealta `image_generation` din Responses:
- mai multe imagini de referință;
- mască (inpainting, aproximativă, după prompt);
- fundal transparent (png/webp);
- dimensiuni 1024×1024, 1024×1536, 1536×1024 sau personalizate (max 3840 px);
- calitate low / medium / high / xhigh / max.

### Costuri
Tarif OpenAI, pe 1M tokeni:
- imagine: intrare $8 · ieșire $30;
- text: intrare $5;
- Batch: jumătate.

Tabelul OpenAI pe imagine (marcat „GPT-Image-2”; de verificat pentru 2.6), la 1024×1024:
- low ≈ $0,006;
- medium ≈ $0,053;
- high ≈ $0,211.

La editare se adaugă tokenii imaginii de intrare.

Estimare, la 4,5 lei/USD (scenariu, nu curs BNR):

| Calitate | Cost estimat |
|---|---|
| medium | ~0,3–0,5 lei / imagine editată |
| high | ~1–1,3 lei / imagine editată |

Prin comparație, 5 credite înseamnă 2,15–2,90 lei, în funcție de pachet (0,43–0,58 lei/credit).

### Fidelitatea produsului real
- Originalul **nu se înlocuiește niciodată**: rezultatul AI e o imagine nouă, adăugată lângă original, cu marcaj intern „editată cu AI” (sursă + model + prompt-tip).
- Vânzătorul alege explicit dacă o folosește.
- Prompturi închise pe operațiuni („doar fundalul”, „doar lumina”), cu instrucțiunea de a nu modifica forma, culorile, textul sau logo-urile produsului.
- Masca pe produs (fundal editabil, produs protejat) unde se poate.
- Verificare după editare: comparație de culoare/contur față de original. Dacă rezultatul deviază, este respins automat și se restituie creditele (mecanismul existent `release`).
- Imagine de catalog (fundal alb/neutru, fără decor) separată de imagini de promovare (decor tematic). În pagina produsului, prima imagine rămâne fotografia reală.

### Propunere de pachet funcțional
Pentru aprobare, nu e implementat:

| Operațiune | Model / calitate | Credite propuse |
|---|---|---|
| Fundal alb de catalog / curățare fundal | Flare / medium | de stabilit (propun 2–3) |
| Iluminare și claritate | Flare / medium | 2–3 |
| Decor tematic (Crăciun, nuntă, botez…) / imagine de promovare | Sunburst / high | 5–8 |
| Variante pentru reclame (format 1:1, 4:5, 9:16) | Sunburst / medium | per format |

**Decizii necesare:**
- modelul (Sunburst vs Flare);
- tarifele în credite;
- dacă imaginile AI pot fi imaginea principală;
- organizarea verificării la OpenAI (cerută pentru modelele de imagine);
- marcajul C2PA / mențiunea „imagine editată cu AI” pe pagina produsului.
