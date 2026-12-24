# Editorul profesional de imagini AI („Editează cu AI”)

Stare: implementat LOCAL, necomis (22.12.2026). Oprit implicit. Testat doar cu răspunsuri AI simulate. Niciun apel AI real.

## Fluxul furnizorului
1. Pe o fotografie din galerie apasă „✨ Editează cu AI” (sau butonul din panoul AI).
2. Alege, pe rând:
   - fotografia;
   - stilul:
     - Fundal alb de catalog
     - Fundal transparent
     - Fotografie de studio
     - Lumină și claritate
     - Decor elegant
     - Decor tematic: 12 ocazii plus „Altă ocazie”
     - Imagine pentru promovare
     - Instrucțiuni personalizate
   - formatul: original, catalog 1:1, postare 4:5, story 9:16, orizontal;
   - instrucțiunile, opțional.
3. Vede costul în credite (`product_image_enhance`, 5 credite, neschimbat) și confirmă explicit: „Confirmă și generează”.
4. Urmărește progresul, apoi compară înainte și după cu un glisor.
5. Alege una dintre acțiuni:
   - **Adaugă în galerie**;
   - **Setează ca imagine principală**: originalul rămâne în galerie;
   - **Regenerează…**: costul se confirmă din nou și se trimite o cerere nouă;
   - **Respinge**: rezultatul temporar se șterge.

Nicio fotografie nu se înlocuiește automat. Limita de 12 fotografii se respectă: dacă galeria e plină, apare un mesaj și nimic nu se schimbă. Modificarea devine definitivă doar la salvarea produsului, ca orice fotografie nouă.

## Fidelitatea produsului
Prompturile au mereu la final un bloc de reguli stricte (`FIDELITY_RULES`). Ele cer păstrarea:
- formei, proporțiilor și numărului de obiecte;
- culorilor reale, texturilor și materialelor;
- inscripțiilor și elementelor personalizate;
- detaliilor lucrate manual.

Regulile interzic:
- accesorii, obiecte duplicate, persoane sau text nou;
- decorul care atinge produsul.

La decor și la promovare, furnizorul vede nota: „Decorul nu este inclus în vânzare”.

## Arhitectura
| Componentă | Fișier |
|---|---|
| Serviciu (model, prompturi, dimensiuni, coadă, stocare temporară) | `backend/src/services/ai/productImageEditor.js` |
| Stocare R2 / locală (simulare) | `backend/src/services/ai/productImageEditStorage.js` |
| Rute `/api/ai/product-image-edit` (`GET /options`, `POST /`, `POST /accept`, `POST /discard`) | `backend/src/routes/productImageEditRoutes.js` |
| Atribuirea în monitorizarea AI + oprirea din Admin | `middleware/aiRouteProtection.js` (`product_image_enhance`) |
| Modalul | `frontend/src/features/aiImageEditor/AiImageEditorModal.jsx` + `.module.css` |
| Logica fără interfață | `frontend/src/features/aiImageEditor/aiImageEditorLogic.js` |
| Integrarea în galerie | `ProductImagesSection.jsx` |

- **Credite:** se folosește mecanismul existent `meterAiRoute`, care rezervă creditele înainte de apelul AI și le debitează doar la succes. Altfel rezervarea se eliberează.
  - Antetul `Idempotency-Key` este egal cu `requestId`, generat la fiecare confirmare explicită. Un dublu-click sau o reîncercare de rețea produce un singur apel AI și o singură debitare.
  - Fără credite suficiente răspunsul este 409 și nu se face niciun apel AI.
- **Model:** `AI_IMAGE_EDIT_MODEL`, implicit `gpt-image-2.6-sunburst`. Pentru evaluarea Flare: `AI_IMAGE_EDIT_MODEL=gpt-image-2.6-flare`, fără alte schimbări de cod. Celelalte funcționalități AI nu sunt atinse.
- **Compatibilitate:** SDK-ul `openai` 6.42 acceptă modelul ca text liber și dimensiunile personalizate. Nu se trimite `input_fidelity`, pe care documentația îl declară nesuportat la 2.6.
  - Dimensiunile personalizate (de exemplu 1008x1792) se trimit doar modelelor 2.5 și 2.6. Pentru alte modele se folosesc dimensiunile standard.
  - Prețurile 2.5 și 2.6 au fost adăugate în monitorizare, la `AI_MODEL_PRICES`.
- **Infrastructură (Render 512 MB):**
  - o singură editare simultană per proces (`AI_IMAGE_EDIT_CONCURRENCY=1`) și o coadă de maximum 4; peste ea răspunsul este 429 „Sunt multe editări în curs”;
  - intrarea este limitată la 25 MB și redusă la cel mult 2048 px (JPEG q92) înainte de trimitere;
  - rezultatul este WebP (q90);
  - răspunsul conține un URL, nu base64;
  - timpul limită este de 180 s, fără reîncercări automate (`maxRetries: 0`).
- **Stocare:**
  - Rezultatele netrecute prin acceptare se salvează în `ai-edits/tmp/<user>/` și se șterg la respingere, la închiderea modalului și la curățarea orară (cele mai vechi de 24 h).
  - La acceptare rezultatul se copiază ca fișier NOU în `products/<user>/ai-edit-*.webp`, adică aceeași regulă de URL ca o fotografie încărcată (`lib/productImageUrls.js`).
  - Stocarea refuză orice scriere sau ștergere în afara acestor căi. **Originalele nu se șterg și nu se suprascriu niciodată.**
- **Securitate:** se acceptă doar fotografii din bucketul Artfest: https, același host și același prefix. Un URL extern sau intern este refuzat, ca protecție împotriva cererilor către adrese arbitrare (SSRF).

## Comutatoare
| Variabilă | Implicit | Rol |
|---|---|---|
| `AI_PRODUCT_IMAGE_EDITOR_ENABLED` (backend) | oprit | pornește editorul; pe un server publicat rămâne OPRIT fără `AI_PRODUCT_IMAGE_EDITOR_PRODUCTION=approved` |
| `VITE_AI_PRODUCT_IMAGE_EDITOR` (frontend) | oprit | butonul „Editează cu AI”; doar în `vite dev` (un build de producție îl are mereu oprit) |
| `AI_IMAGE_EDITING_ENABLED` | oprit | DOAR fluxurile vechi (gpt-image-1, imaginile homepage) - rămân oprite |
| `AI_IMAGE_EDIT_MODEL` | `gpt-image-2.6-sunburst` | modelul |
| `AI_IMAGE_EDIT_MOCK=1` | oprit | simulare locală (sharp), fără AI; imposibilă pe servere |
| `AI_IMAGE_EDIT_PREMIUM_ENABLED=1` | oprit | calitatea superioară (`high`); fără tarif aprobat rămâne oprită |
| `AI_IMAGE_EDIT_TRANSPARENT=0` | pornit | ascunde fundalul transparent |
| `AI_IMAGE_EDIT_CONCURRENCY` / `_TIMEOUT_MS` / `_WEBP_QUALITY` | 1 / 180000 / 90 | resurse |
| `PUBLISH_AI_CHECK_CACHE_MINUTES` | 30 (max 1440) | cache-ul verificării AI la publicare |

**Limitările simulării:**
- Fișierele simulate stau local, în `%TEMP%/artfest-ai-image-edits`, și sunt servite de `/api/ai/product-image-edit/mock-file`.
- Galeria le afișează, dar salvarea produsului le refuză, pentru că nu sunt URL-uri R2. Simularea verifică fluxul și interfața, nu salvarea finală.

## Costuri estimate
Sursa: developers.openai.com/api/docs/pricing, 22.12.2026. Tarifele per token: imagine la intrare $8/1M, imagine la ieșire $30/1M, text la intrare $5/1M. Tabelul per imagine (1024², GPT-Image-2) dă: low $0.006, medium $0.053, high $0.211. Pentru Sunburst costul trebuie confirmat cu `usage` la testul real.

| Calitate | Cost estimat per editare | La 4,5 lei/USD |
|---|---|---|
| Standard (medium), 1024² | ~$0.06–0.08, cu imaginea de intrare | ~0,27–0,36 lei |
| Standard, story/postare (~1,7× pixeli) | ~$0.09–0.12 | ~0,40–0,55 lei |
| Superioară (high), 1024² | ~$0.22–0.26 | ~1,0–1,2 lei |
| Superioară, story/postare | ~$0.35–0.45 | ~1,6–2,0 lei |

Valoarea unui credit vândut este de 0,43–0,58 lei, conform pachetelor 29/49/129 lei. 5 credite înseamnă 2,15–2,90 lei.

## Tarife propuse (NEaplicate)
- **Standard:** rămâne **5 credite**, adică tariful actual, neschimbat. Marja acoperă și formatele mari.
- **Calitate superioară:** propun **12 credite** (5,2–7,0 lei pentru un cost de ~1,0–2,0 lei). Alternativă: 10 credite, dacă testul real arată costuri spre limita de jos.
  - Implementarea are nevoie de o funcționalitate separată în `config/aiFeatures.js` (de exemplu `product_image_enhance_premium`). Până la aprobare rămâne oprită.

## Testul real propus (așteaptă aprobarea numărului de imagini și a bugetului)
1. Pe DEV, cu `AI_IMAGE_EDITING_ENABLED=1` și modelul Sunburst, pe un singur cont de furnizor de test.
2. Se folosesc 8 fotografii reprezentative:
   - ceramică lucioasă;
   - textil cu broderie;
   - bijuterie mică;
   - lumânare;
   - obiect cu inscripție sau gravură personalizată;
   - lemn;
   - produs transparent din sticlă;
   - fotografie slabă luată cu telefonul.
3. Fiecare fotografie se editează cu 3 stiluri: catalog alb, studio și decor tematic. Rezultă 24 de imagini standard.
4. Se adaugă 4 imagini cu fundal transparent și 4 cu calitate superioară, pentru comparație.
5. **Total: 32 de imagini, buget estimat ~$3–4 (~15–18 lei). Plafon propus: $6.**
6. Se evaluează fiecare imagine:
   - fidelitatea formei, a culorilor și a textului;
   - absența obiectelor adăugate;
   - calitatea fundalului;
   - durata;
   - costul real din `usage`, din monitorizarea AI.
7. Opțional, aceleași 8 × 1 imagini cu Flare, pentru comparația de viteză și cost: încă ~$0.5.
8. Înainte de test, contul OpenAI poate cere verificarea organizației (Organization Verification) pentru modelele de imagine.

## Verificarea AI la publicare (gratuită, automată)
- Un produs existent cu textul neschimbat nu mai declanșează un apel AI nou. Furnizorul vede: „Textul produsului nu s-a schimbat…”.
- Verificările deterministe rulează în continuare.
- Cache-ul pe server după conținut, limita orară și închiderea verificării doar de către Admin rămân neschimbate. Durata cache-ului se poate mări din `PUBLISH_AI_CHECK_CACHE_MINUTES`.

## Integrare în formularele reale (22.12.2026)
- „Adaugă produs” / „Editează” (magazin, catalog) deschid **Smart Listing** (`VITE_SMART_LISTING_ENABLED=1`): `SmartListingPage.jsx` (adăugare, 4 pași) și `SmartListingEditPage.jsx` (editare). ProductModal e doar „Editorul avansat”.
- „✨ Editează cu AI” apare pe fiecare fotografie încărcată în ambele (`features/aiImageEditor/useAiPhotoEditor.jsx` + `renderItemExtra` din ProductPhotoUploader), plus în editorul avansat.
- Toate abonamentele; costul în credite e afișat înainte, cu „Cumpără credite” (/desktop#credite-ai); fără credite suficiente: mesaj + link, funcția rămâne vizibilă.
- Activare locală pregătită: `backend/.env` AI_PRODUCT_IMAGE_EDITOR_ENABLED=1, `frontend/.env.development.local` VITE_AI_PRODUCT_IMAGE_EDITOR=1 (backend-ul trebuie repornit).
