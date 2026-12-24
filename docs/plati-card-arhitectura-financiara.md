# Plăți cu cardul: riscuri financiare Artfest și arhitectura propusă

Stare: analiză (2026-12-21). Nimic din secțiunile 3–6 nu este implementat. Implementarea cere aprobare separată.
Secțiunile 1–2 (sesiuni duplicate, expirare) sunt implementate local, necomise.

Fapte verificate în Stripe TEST și în cod:

- **Contul Connect al vânzătorilor**
  - Express, `controller.losses.payments = "application"`: **Artfest răspunde de soldurile negative**.
  - Plăți către bancă: zilnic, cu `delay_days = 7`.
- **Tipul plăților:** „separate charges and transfers”. Clientul plătește pe contul Artfest. Transferul către vânzător pleacă imediat după webhook și este: produse + transport − comision − taxa Stripe alocată.
- **Taxa Stripe:** Stripe nu o returnează la rambursare, nici integrală, nici parțială (documentația Stripe Connect, „refunds and disputes”).
- **Rambursare integrală** (`executeFullRefund`):
  - se recuperează tot transferul (G − F), iar clientul primește G;
  - **Artfest pierde F**, taxa întreagă.
- **Rambursare parțială / retur** (`orderRefundService`):
  - se recuperează `transfer × R / brut`, clientul primește R;
  - **Artfest pierde F × R / G**, partea proporțională din taxă.
- **Recuperarea transferului**
  - Funcționează doar dacă vânzătorul are sold în Stripe.
  - După 7 zile, banii sunt deja în banca vânzătorului. Atunci rambursarea se blochează cu `vendor_insufficient_funds` și clientul nu e rambursat automat.

## 1. Sesiuni de plată duplicate (implementat)

- **Pașii, înainte de orice sesiune nouă** (marketplace, domeniu propriu, reluare, ofertă acceptată):
  - starea comenzii se recitește din DB; plătită → refuz;
  - toate sesiunile anterioare se închid, chiar dacă regula de expirare e inactivă;
  - plată reușită → refuz; plată în curs (de ex. 3-D Secure neterminat) → refuz, fără o nouă încasare;
  - dacă Stripe nu poate fi verificat → refuz.
- **Cereri simultane:** cheia de idempotență Stripe e formată din comandă + sesiunile cunoscute.
  - Aceleași sesiuni → aceeași sesiune Stripe.
  - Dacă prima cerere e încă în lucru → a doua primește `card_payment_in_progress`.
  - `expires_at` e rotunjit la minut, ca parametrii să fie identici.
- **Fișiere:** `payments/orchestrator.js`, iar `closeOrderPaymentSessions` întoarce în plus `sessionIds`.

## 2. Expirarea comenzilor neplătite (implementat; DRY_RUN doar local/DEV)

- **Configurare:** doar variabilele existente, fără altele noi obligatorii.
  - `CARD_PAYMENT_EXPIRY_ENABLED=true` + `CARD_PAYMENT_EXPIRY_START_AT=<momentul activării>`.
  - DRY_RUN e implicit.
  - Se analizează doar comenzile plasate după START_AT, deci comenzile istorice nu sunt atinse.
- **Termenul de plată (2 ore)** e afișat clientului (marketplace: comandă cu cont și fără cont; domeniul propriu) **doar când regula e activă**. În DRY_RUN nu apare, ca să nu promitem un termen care nu se aplică.
- **Stocul se reface exact o dată:** anularea e o singură tranzacție, cu condiții pe statusul livrării și al comenzii.
- **Plata confirmată simultan cu expirarea:**
  - câștigă exact una dintre ele (test pe PostgreSQL real);
  - dacă plata ajunge după anulare, webhook-ul o rambursează automat;
  - plata în curs (3-D Secure) amână expirarea.
- **Activarea în producție** (neaprobată):
  1. o perioadă cu DRY_RUN;
  2. analiza jurnalului `[card expiry] [VERIFICARE]`;
  3. apoi `CARD_PAYMENT_EXPIRY_DRY_RUN=false`.

## 3. Recuperarea costurilor nerecuperabile (propunere, cere migrație și termeni aprobați)

### 3.1 Principii
1. Clientul primește întotdeauna suma datorată legal. Rambursarea nu depinde de soldul vânzătorului și nu se micșorează cu taxe.
2. Costul real se înregistrează la fiecare rambursare, indiferent cine răspunde de el.
3. Recuperarea de la vânzător se face doar cu responsabil stabilit și doar pe baza unei reguli contractuale aprobate. Niciodată pentru erori Artfest.
4. Recuperarea se face prin decontări ulterioare (compensare din transferurile viitoare), transparent, cu o cheie unică per cost. Nicio deducere dublă.

### 3.2 Schema propusă (nicio migrație aplicată)
```
VendorCostCharge                       -- un cost real, o singură dată
  id, vendorId, orderId, shipmentId?, orderRefundId?, returnRequestId?
  kind            STRIPE_FEE_LOST | RETURN_SHIPPING | OUTBOUND_SHIPPING_LOST | DISPUTE_FEE | OTHER
  amountCents     costul REAL (balance_transaction Stripe / factura curierului)
  currency
  responsibleParty  VENDOR | CUSTOMER | ARTFEST | PAYMENT_PROVIDER | UNDETERMINED
  reasonCode      vendor_refused_to_ship | vendor_stock_error | vendor_late_shipping |
                  customer_withdrawal | customer_cancel_before_ship | product_not_as_described |
                  artfest_error | payment_provider | other
  reasonNote, decidedByUserId, decidedAt
  ruleVersion     versiunea regulii contractuale aplicate (ca la comisioane)
  status          RECORDED | RECOVERABLE | PARTIALLY_RECOVERED | RECOVERED | WAIVED | DISPUTED
  idempotencyKey  UNIQUE  (ex. "fee:<orderRefundId>", "return-ship:<returnRequestId>")

VendorCostRecovery                     -- fiecare compensare efectivă
  id, chargeId, orderTransferId?, amountCents, createdAt
  UNIQUE (chargeId, orderTransferId)
```
- **Registrul vânzătorului:** fiecare recuperare devine o intrare `ADJUSTMENT` (tipul există deja), vizibilă în decont.
- **Sold datorat de vânzător** = Σ RECOVERABLE − Σ recuperat − Σ WAIVED. Se afișează Adminului și vânzătorului.
- **Compensarea la transfer:**
  - în tranzacția care creează transferul, se scade din costurile deschise ale vânzătorului cel mult suma transferului;
  - se scrie câte un `VendorCostRecovery` pentru fiecare cost compensat;
  - blocarea per comandă și cheia unică previn dublarea.

### 3.3 Costul real per caz
| Caz | Cost Artfest azi | Calcul |
|---|---|---|
| Rambursare integrală înainte de expediere | taxa Stripe întreagă | `fee` din balance_transaction (partea vânzătorului, cum o alocă deja `allocateStripeFee`) |
| Rambursare parțială / retur | taxa proporțională | `feeVânzător × R / brutVânzător` |
| Retur cu AWB Artfest | transportul de retur, dacă costBearer ≠ vânzător | costul din AWB (costBearer există deja) |
| Dispută / chargeback | taxa de dispută + suma, dacă e pierdută | evenimentele `charge.dispute.*` |

### 3.4 Cine suportă costul (propunere, de aprobat)
| Situație | Responsabil propus | Recuperare de la vânzător |
|---|---|---|
| Vânzătorul refuză / nu poate expedia, stoc greșit, întârziere peste termen | VENDOR | da, taxa Stripe + transportul pierdut |
| Clientul se retrage (dreptul legal de retragere) | CUSTOMER | taxa: da, ca un cost comercial al vânzării (vânzătorul e comerciantul). Transportul retur: după regula costBearer și informarea clientului |
| Clientul anulează înainte de expediere | CUSTOMER | taxa: da (cost comercial al vânzătorului) |
| Produs neconform / deteriorat | VENDOR | da |
| Eroare Artfest (preț, stoc afișat greșit, defect tehnic) | ARTFEST | **niciodată** |
| Plată eșuată / procesator | PAYMENT_PROVIDER | nu |
| Nedeterminat | UNDETERMINED | nu, până la decizia Adminului |

Observație: costul retragerii clientului nu poate fi trecut în sarcina clientului prin reducerea rambursării. Suma datorată legal se rambursează integral. Costul rămâne o chestiune între Artfest și vânzător, pe baza contractului.

### 3.5 Reguli contractuale necesare (în termenii pentru vânzători, înainte de implementare)
1. Ce costuri pot fi refacturate sau compensate: taxa reală a procesatorului de plăți pentru tranzacțiile rambursate, transportul pierdut, taxele de dispută. Doar costul real, fără adaos.
2. Cine stabilește responsabilul (Adminul), cu motivarea vizibilă pentru vânzător și un drept de contestare într-un termen (de exemplu 14 zile), cu stare DISPUTED.
3. Compensarea din decontările ulterioare. Dacă nu există decontări într-un termen, emiterea unei facturi sau notificări de plată.
4. Situațiile excluse: erorile Artfest și cazurile nedeterminate.
5. Versionarea regulii (`ruleVersion`), aplicată doar costurilor apărute după acceptarea ei, ca la politica de comisioane.
6. Tratamentul fiscal al refacturării (factură, TVA): **de verificat cu contabilul / documentația SmartBill**. Nu presupunem clasificarea fiscală.

## 4. Separate charges vs. Direct charges vs. Manual capture

| | Separate charges & transfers (azi) | Direct charges | Manual capture |
|---|---|---|---|
| Unde se face plata | contul Artfest | contul vânzătorului | mecanism separat, compatibil cu ambele |
| Rambursări / dispute | din soldul Artfest; recuperare prin reversare | din soldul vânzătorului | autorizarea neîncasată se anulează fără rambursare |
| Taxa Stripe | o plătește Artfest și o deduce din transfer | o plătește vânzătorul (sau platforma, după configurație) | — |
| Coș cu mai mulți vânzători | da (un transfer per vânzător) | **nu** (o plată = un cont) | — |
| Pentru domeniul propriu (un vânzător) | da | posibil | — |
| Cu conturile Express actuale | da | **nerecomandat de Stripe** pentru Express v1 / `application_express`; necesită `card_payments` pe contul vânzătorului | da |
| Răspunderea pentru sold negativ | Artfest (`losses = application`); Stripe recomandă platformei să își asume răspunderea la plăți indirecte | ar putea trece la Stripe doar cu `losses = stripe`, care cere altă configurație de cont | neschimbată |

- **Manual capture:**
  - autorizare valabilă de obicei **7 zile** pentru cardurile online (extinsă până la 30 de zile doar pe prețuri IC+ sau cu acordul Stripe);
  - pe Checkout: `payment_intent_data.capture_method = manual`;
  - util când vânzătorul confirmă comanda în câteva zile: dacă refuză, autorizarea se anulează, banii nu au fost încasați, nu există rambursare și nici reversare;
  - documentația citită nu precizează taxa la anularea unei autorizări (**de confirmat cu Stripe**);
  - nepotrivit pentru produsele personalizate sau serviciile cu termene mai lungi de 7 zile.
- **Trecerea la `losses = stripe` sau la alt tip de cont:**
  - Stripe spune că plătitorul taxelor se stabilește **doar la crearea contului** și nu se poate schimba ulterior;
  - pentru celelalte proprietăți, documentația citită nu confirmă că se pot schimba;
  - în practică, asta înseamnă **conturi noi / onboarding din nou** pentru vânzători;
  - nu am modificat nimic.
- **Concluzie:** nu putem elimina răspunderea Artfest pentru soldurile negative păstrând plățile pe contul Artfest (separate charges). Riscul se reduce în trei feluri:
  1. transfer mai târziu (secțiunea 5);
  2. manual capture pentru confirmarea vânzătorului;
  3. compensare din decontări (secțiunea 3).

## 5. Momentul transferului către vânzător (analiză; neimplementat)

- **Generarea AWB-ului nu ajunge.** Un AWB poate fi creat și anulat fără predarea coletului.
- **Sameday:**
  - status-sync are deja tranziția operațională spre `IN_TRANSIT` (faza 1) și salvează DELIVERED / REFUSED / RETURNED ca evenimente confirmate de Sameday;
  - **maparea `statusMap` e goală implicit**, iar `COURIER_STATUS_SYNC_ENABLED=false` pe DEV;
  - transferul „după predare” ar folosi primul status confirmat de Sameday de tip preluat de curier sau `IN_TRANSIT`. ID-urile se completează doar după confirmare din `GET /api/public/status-list` (regula existentă: nu se deduc din texte).
- **Curier propriu al vânzătorului** (fără integrare): predarea e doar declarată. Opțiuni:
  1. transfer la confirmarea livrării de către client sau după un termen fără reclamație (de exemplu 7 zile de la livrarea declarată + tracking valid);
  2. transfer la expediere declarată, dar cu o rezervă pe soldul vânzătorului.

  Recomandare: 1, cu termen maxim.
- **Produse personalizate:** producția durează, iar riscul de refuz e mai mare înainte de producție. Varianta propusă: transfer la predarea către curier; eventual o confirmare a vânzătorului la plasare (dacă vânzătorul nu confirmă, comanda se anulează înainte de producție).
- **Servicii pentru evenimente:** nu există colet. Transferul după data evenimentului + un termen de reclamație, sau în tranșe (avansul există deja ca mecanism separat).
- **Constrângeri Stripe:**
  - fără limită documentată de timp pentru transfer;
  - `source_transaction` așteaptă disponibilitatea fondurilor;
  - Stripe recomandă reținerea fondurilor doar cu un scop clar (livrarea se califică);
  - plățile automate pot interfera cu transferurile fără `source_transaction`; noi îl folosim.
- **Efect:** cu transferul după predare, o anulare înainte de expediere nu mai cere reversare. Rămâne doar taxa Stripe, recuperabilă după secțiunea 3.

## 6. Identitatea magazinului în emailurile către cumpărător (de implementat separat)

Azi, pe domeniul propriu, emailurile de plasare sunt oprite (`emailsEnabled=false`). Dar următoarele pleacă cu identitatea Artfest:

| Moment | Template actual | Necesar pentru domeniul propriu |
|---|---|---|
| Plata confirmată | (marketplace: confirmare comandă / /multumim) | email „de la” numele magazinului, link spre `https://<domeniu>/comanda/<id>#t=` |
| Expirarea comenzii | `card_payment_expired` | același conținut, cu numele și linkul magazinului |
| Anulare de vânzător | `order_cancelled_guest` | numele magazinului, motivul, informația de rambursare |
| Rambursare | `order_refund_pending/succeeded/failed` | numele magazinului, suma, termenul băncii |
| Plată sosită după anulare (rambursare automată) | `refundBlockedOrderPayment` → email client | idem |

Modificări necesare:
1. Un singur selector `buyerBrand(order)`: dacă `salesChannel = OWN_STORE`, întoarce numele magazinului, domeniul verificat, logo-ul și contactul; altfel Artfest.
2. Parametrizarea template-urilor existente (antet, semnătură, linkuri, `reply-to` = contactul magazinului).
3. Expeditorul tehnic rămâne domeniul Artfest verificat (SPF/DKIM). Numele afișat devine „<Magazin> (prin Artfest)”. Trimiterea de pe domeniul magazinului ar cere verificare DNS per magazin, deci altă etapă.
4. Mențiunea legală a operatorului de plăți: Artfest, pentru că plata se face pe contul Artfest.

## 7. Etapa implementată 2026-12-21 (local, necomisă; totul OPRIT implicit)

Direcție aprobată: separate charges & transfers + conturile Express existente; fără Direct Charges / Manual Capture; fără onboarding refăcut.

**Evidența costurilor** (`services/vendorCosts.js`, migrația `20261221120000_vendor_cost_ledger`, NEAPLICATĂ):
- `VendorCostCharge`: comandă, vânzător, rambursare, canal, tip, motiv, responsabil, cine suportă, cost real, recuperat, versiunea regulii, status. Cheia unică `fee:<rambursare>:<vânzător>` / `shortfall:<rambursare>:<transfer>`. Baza refuză `recoveredCents > amountCents` (CHECK).
- `VendorCostRecovery`: fiecare compensare (+) și anulare de compensare (-), cheie unică per sursă.
- `VendorCostEvent`: istoricul (creare, responsabil, recuperare, contestare, renunțare).
- Costul: integrală = taxa Stripe alocată vânzătorului (ledger SALE, `meta.stripeFeeAllocated`); parțială = proporțional cu suma rambursată; cumulat plafonat la taxa alocată. Comenzile fără alocare (istorice) nu generează nimic.
- Responsabilul e NEDETERMINAT implicit (decide Adminul). Regula `2027-03-costs-draft` nu e aprobată, deci nimic nu devine datorat (status RECORDED).
- Comutatoare: `VENDOR_COST_TRACKING_ENABLED` (după aplicarea migrației), `VENDOR_COST_RECOVERY_ENABLED` + regula aprobată în cod (compensarea din transferul următor, plafonată, sub blocarea comenzii), `REFUND_COVER_VENDOR_SHORTFALL` (sold insuficient: clientul e rambursat oricum, datoria vânzătorului e înregistrată; implicit rambursarea se oprește ca înainte).
- Transfer compensat apoi reversat / transfer neexecutat: compensarea se anulează proporțional, iar datoria redevine deschisă.
- Vizibilitate: Admin `/api/admin/vendor-costs` (pagina „Facturare”), vânzător `/api/vendor/costs` (pagina „Facturare și comisioane”, cu contestare). Panoul nu apare cât timp evidența e oprită.

**Momentul transferului** (`services/transferReleasePolicy.js`): politică pură, NECONECTATĂ (`TRANSFER_RELEASE_POLICY_ENABLED` + `START_AT`). Regulile sunt: Sameday DELIVERED confirmat pe AWB-ul curent; curier propriu (AWB + livrare + 3 zile); ridicare personală; personalizat (aprobarea personalizării + livrare); eveniment (data + 2 zile). Există revizuire Admin, blocare Admin cu termen și eliberare la termen fără incident (fără blocare nedeterminată). Comenzile plătite înainte de START și cele cu politica oprită: LEGACY (fluxul actual).

**Emailuri magazin propriu** (`services/storefront/buyerBrand.js`): confirmarea plății (nou, doar OWN_STORE, o dată per comandă), expirarea, rambursarea și rambursarea automată au numele magazinului la expeditor, în antet și în subiect, fără logo sau linkuri marketplace. Anularea folosea deja aceeași regulă (comun: `ownStoreEmailHtml`). Marketplace: neschimbat.

## Recomandarea pentru arhitectura financiară finală
1. Păstrăm **separate charges & transfers** pentru marketplace și domeniul propriu (un singur flux, coșuri cu mai mulți vânzători, conturile Express existente).
2. **Mutăm transferul** la predarea confirmată către curier (Sameday, după maparea confirmată) sau la livrarea confirmată pentru curierul propriu. Serviciile și produsele personalizate au regulile din secțiunea 5.
3. **Înregistrăm costurile nerecuperabile** cu responsabil și le compensăm din decontări, după aprobarea termenilor (secțiunea 3). Rambursarea clientului nu depinde de soldul vânzătorului.
4. **Activăm expirarea** în producție după o perioadă DRY_RUN.
5. **Manual capture** doar ca opțiune pentru „confirmarea vânzătorului”, la produsele livrabile în 7 zile, după confirmarea costurilor cu Stripe.
6. **Direct charges / `losses = stripe`** nu le recomandăm acum. Ar cere onboarding din nou și nu se potrivesc coșurilor cu mai mulți vânzători.
