# Sameday: finalizarea curieratului (audit 2026-12-21)

Sursele: cod local, `Downloads/API custom documentation - v3.6.pdf`, `Downloads/sameday-swagger-copied.txt` și lista publică de statusuri citită de pe Sameday DEMO (`GET /api/public/status-list`, fără autentificare, 79 de statusuri). Nu am generat AWB-uri, nu am făcut operațiuni financiare și n-am creat comenzi pe DEV.

## 1. Ce există deja (nu se reimplementează)

| Zonă | Stare |
|---|---|
| Cont unic | `CourierAccount` PLATFORM (Artfest). Furnizorii nu au credențiale. Ridicarea de la furnizor se face prin `thirdPartyPickup` (`VendorPickupAddress`). Mediile demo și production sunt separate (`samedayEnvironment.js`). |
| Livrare la adresă și easybox / PUDO | Checkout pe magazin (`checkoutFulfillment.js`, `deliverySelection.js`), nomenclator, alegerea lockerului (`OohLocationPicker`, revalidare live) și `oohLastMile` la AWB. |
| AWB | `awbService.js`: blocaje, colete și greutate, adresă corectată, ramburs calculat pe server, referință stabilă `ARTFEST-SHIPMENT-<id>[-R<n>]`, rezervare unică (`awb_in_progress`, P2002), recuperare după timeout, gardă AWB real (`COURIER_AWB_LIVE_ENABLED`). |
| Etichete | A6/A4: descărcare și tipărire (furnizor), Admin în „Ridicări”. |
| Anulare | Rezervare unică, stări `IN_PROGRESS` / `UNKNOWN`, rezolvare din Admin. Comanda nu se anulează cât timp există un AWB activ. |
| Retururi | Retur standard (serviciul 10): AWB generat doar de Admin, cost pe `costBearer`, tracking RETURN cu `returnStatusMap` (gol). Easybox Return (24) nu e implementat. |
| Urmărire | `status-sync` + `ShipmentTrackingEvent` (deduplicare), istoric pentru furnizor și Admin, notificarea „Colet preluat”. Jobul e oprit (`COURIER_STATUS_SYNC_ENABLED`). |
| Administrare | Admin > Curieri (stare cont, tarife Artfest pe metodă, magazine opt-in), Admin > Ridicări (AWB-uri, anulări, retururi). |
| Canale | Marketplace: complet. Comenzi manuale: același AWB din panoul furnizorului (fără restricție de canal). Domeniu propriu: furnizorul generează AWB din dashboard ca la marketplace, dar opțiunea „Sameday prin Artfest” din checkout-ul site-ului e oprită (`samedayEnabled: false`, fără interfață pe site). |

## 2. Completat în această etapă (local, necomis, fără migrații)
- `shippingBilling.recordAwbReportedCost` scrie `awbCost` (costul raportat de Sameday la emiterea AWB) în `ShipmentDelivery.carrierCostAwbReported`, o coloană existentă și doar informativă. E apelat fără blocare după salvarea AWB, doar pentru expedierile către client (OUTBOUND). Nu atinge `carrierCost`, `vendorShippingCost`, `carrierCostFinal`, ledger-ul sau facturile.
- `couriers/tracking/transferReleaseInput.js` (NECONECTAT) construiește intrarea pentru `transferReleasePolicy.js`. Folosește doar evenimentele mapate ale AWB-ului curent, iar rambursările blochează transferul. Cheia de procesare e stabilă. Generarea AWB nu contează ca dovadă de expediere.
- Teste: `transferReleaseInput.test.js` (3) + garda Sameday și coletele: 10/10.

## 3. Statusuri Sameday (lista publică DEMO; semantica trebuie confirmată de Sameday)

Etichetele sunt oficiale (din API), dar Sameday nu publică semnificația lor. Pe contul autentificat, lista are mai multe ID-uri (98 în producție, 2026-11-02). **Nu am scris nimic în `statusMap`.**

| Moment | ID-uri candidate (eticheta oficială) | Observații |
|---|---|---|
| AWB generat | 1 „Expedierea a fost înregistrată.” | La noi = `CourierAwb CREATED` (răspunsul la POST); statusul nu e necesar. |
| Preluare | 4, 38, 132, 145 (deja aprobate ca IN_TRANSIT), 116 „ridicat și urmează să fie procesat”, 113 / 173 (OOH) | 23 = curier alocat, NU preluare. |
| Transport | 7, 56, 57, 60, 63, 157, 25, 26, 172, 175, 33, 78 | Doar informative (timeline). |
| Livrare efectivă | 9 și 149 „Coletul a fost livrat cu succes.” | Două ID-uri cu aceeași etichetă: de confirmat diferența (de ex. adresă vs. easybox). |
| Refuz | 11 „Coletul tău a fost refuzat la livrare.” | 128 = livrare anulată la cererea destinatarului (de confirmat dacă e refuz). |
| Retur | în curs: 29, 93, 81; returnat expeditorului: 16, 46, 75 „Ți-am returnat coletul cu succes.”; 79 = termen de păstrare expirat | Trei ID-uri cu aceeași etichetă. |
| Anulare | 15, 111, 151, 152 „Expedierea a fost anulată.” | La noi, anularea e confirmată de `DELETE /api/awb` (204). |
| Ramburs | 161 „Rambursul a fost transferat.” | Util pentru reconcilierea rambursului. |
| Excepții | 10/165 nelivrat, 47/48/174 adresă eronată, 19/20/49/53/54 despăgubiri, 51/62/97/107/110/119/120/155 negăsit, 83/94/150 deteriorat | Merg la Admin, nu se aplică automat. |

Ce trebuie cerut la Sameday: semnificația ID-urilor 9 față de 149, 16/46/75 și 15/111/151/152; lista pentru contul autentificat; formatul de timp pentru `status-sync`. După confirmare, maparea se scrie doar în `publicConfig.statusMap` (fără cod nou). Livrarea confirmată devine atunci intrare pentru `transferReleasePolicy`.

## 4. Costurile de curierat (evidență existentă)

| Valoare | Unde există deja |
|---|---|
| Transport afișat cumpărătorului / plătit de cumpărător | `Shipment.price` + `ShipmentDelivery.shippingCost` (fix după plasare), `pricingSource` |
| Cost estimat Sameday la plasare | `ShipmentDelivery.carrierCost` (estimate-cost) |
| Cost raportat la AWB | `carrierCostAwbReported` (completat acum) + `CourierAwb.providerMeta.cost` |
| Cost final (factura Sameday) | `carrierCostFinal` / `Source` / `At`: coloane existente, fără sursă de completare |
| Cine suportă transportul | `Shipment.fulfillment` (`ARTFEST_SAMEDAY` = Artfest încasează transportul, F1) / `VENDOR_COURIER`; `vendorShippingCost` (refacturare: neconectat) |
| Marja Artfest | derivabilă: `shippingCost − carrierCostFinal` la `ARTFEST_SAMEDAY` (fără coloană; nu introduc marje) |
| Ramburs, greutate sau km suplimentari | inexistente; sursa ar fi borderoul facturii (`/api/client/download-ledger-for-invoice/{factură}`) |
| Retururi | `recordReturnCarrierCost` după `costBearer` (SPLIT blocat) |
| Colete refuzate | inexistent (costul returului la expeditor nu e evidențiat) |

**Propunere:** diferențele dintre factura Sameday și suma încasată, cu responsabil furnizorul, se înregistrează în `vendor_cost_ledger` (`VendorCostCharge`) cu tipuri noi (`SHIPPING_COST_DIFFERENCE`, `REFUSED_PARCEL_RETURN`, `COD_FEE`). Dedublarea s-ar face după AWB + linie de factură, iar recuperarea folosește același mecanism (oprit). Nu am implementat: presupune reguli de tarif și cine suportă diferențele.

## 5. Ramburs și decontări (DECIZIE NECESARĂ)

**Ce se întâmplă azi:**
- Orice AWB generat din Artfest folosește contul Artfest (`awbPayment = 1`), iar `cashOnDelivery` = suma calculată pe server.
- Sameday încasează rambursul și îl virează **titularului contractului, adică Artfest** (statusul 161 confirmă transferul).
- Furnizorul **nu** primește banii direct, deși ledger-ul tratează COD ca vânzare încasată de furnizor (comisionul i se facturează lunar).
- **Nu există nicio evidență a sumei datorate furnizorului** din rambursurile încasate de Artfest și nicio blocare a rambursului pe contul comun.

**Date disponibile pentru reconciliere (Swagger):**
- `/api/client/cod-ledger-download` (CSV cu AWB-urile din borderourile de ramburs, maximum 31 de zile);
- `/api/client/cod-transferred-ledgers-export` (borderouri transferate);
- `/api/client/download-ledger-for-invoice/{nr}` (borderoul facturii).

Identificarea: după numărul AWB și `clientInternalReference` (`ARTFEST-SHIPMENT-<shipmentId>`).

**Card:**
- La `ARTFEST_SAMEDAY` (F1), transportul rămâne la Artfest și NU intră în transferul către furnizor, deci factura Sameday e acoperită de suma încasată.
- La `VENDOR_COURIER` cu AWB generat pe contul Artfest, transportul intră în transferul către furnizor, iar Artfest plătește factura Sameday din fonduri proprii. `vendorShippingCost` (refacturarea) există, dar nu e conectat.

**Variante de aprobat:**
- **A.** Blocăm rambursul pe contul Artfest până la aprobarea decontării; COD doar prin curierul propriu al furnizorului.
- **B.** Artfest încasează rambursul, ține evidența datoriei pe furnizor (produse + transport furnizor − costuri) și decontează periodic. Cere un ledger de decontare, reconciliere cu borderourile și un document contractual.
- **C.** Ramburs doar la `ARTFEST_SAMEDAY`, cu decontare automată după borderoul 161.

Separat: AWB pe contul Artfest pentru `VENDOR_COURIER` cu plată card trebuie oprit, mutat pe `ARTFEST_SAMEDAY` sau compensat prin `vendorShippingCost` / `vendor_cost_ledger`.

## 6. Beneficiul Business: două transporturi pe lună

Există definiția neactivă în `config/subscriptionPlans.js` (`includedShipments`: 2 pe lună, fără reportare, contractul Artfest, marketplace + domeniu propriu, fără retururi, internațional, supradimensionate sau taxe suplimentare).

**Lipsesc:**
- valoarea maximă suportată;
- evidența consumului (de exemplu `PlanBenefitUsage`: furnizor, lună, expediere, valoare, unic pe expediere);
- momentul consumului (la AWB generat? anularea îl restituie?);
- aplicarea în calcul: Artfest suportă `min(cost, plafon)`, iar restul revine furnizorului.

Nu am implementat nimic; se decide odată cu varianta din secțiunea 5.

## 7. Ce rămâne pentru finalizare
1. Confirmarea Sameday pentru semnificația statusurilor (secțiunea 3) și formatul `status-sync`; credențiale DEMO valide (cele actuale primesc 403 pe DEMO).
2. Decizia privind circuitul rambursului (secțiunea 5) și cine suportă costurile suplimentare (secțiunea 4).
3. Sameday prin Artfest pe domeniul propriu: interfața de checkout a site-ului (alegerea metodei + easybox) și pornirea `samedayEnabled`.
4. Easybox Return (24), costul coletelor refuzate, completarea `carrierCostFinal` din borderoul facturii.
5. Regulile beneficiului Business (secțiunea 6).

## 8. Varianta B aprobată (2026-12-21): implementare locală, OPRITĂ

Totul e local și necomis. Migrația `20261221140000_cod_settlement_ledger` **nu e aplicată** pe nicio bază (testată doar pe PostgreSQL temporar).

### Ce s-a construit

**Evidența rambursurilor (`services/codSettlement.js`)**
- Un rând `CodCollection` pentru fiecare AWB cu ramburs, comun pentru marketplace, domeniu propriu și comenzi manuale.
- Câmpuri separate:
  - suma așteptată;
  - produsele;
  - transportul plătit de client;
  - avansul;
  - comisionul (informativ);
  - costul Sameday (din factură, altfel cel raportat la AWB);
  - transportul reținut de Artfest;
  - suma de decontat.
- Statusuri:
  - `EXPECTED`: estimat;
  - `REPORTED`: apare în borderou;
  - `AVAILABLE`: încasare confirmată în bancă, cu suma egală;
  - `SETTLED`: decontat;
  - în afara drumului principal: `MISMATCH`, `CANCELLED`, `NOT_COLLECTED`.
- Livrarea confirmată de curier **nu** face suma disponibilă.

**Borderourile Sameday (`CodRemittance` / `CodRemittanceLine`)**
- Importul se face o singură dată pentru fiecare referință (amprentă SHA-256). Același conținut e idempotent; alt conținut cu aceeași referință e refuzat.
- Potrivirea se face pe numărul AWB: `MATCHED`, `AMOUNT_MISMATCH`, `DUPLICATE` sau `UNMATCHED`.
- Pentru CSV, numele coloanelor le dă Adminul. Nu se presupune niciun format.
- Confirmarea bancară e acceptată doar dacă suma este egală cu totalul borderoului.

**Deconturile (`VendorSettlement` / `VendorSettlementItem`)**
- Fluxul: ciornă → aprobat → plătit (plata e înregistrată manual, fără transfer automat). Anularea e posibilă doar înainte de plată.
- Protecții contra decontării duble:
  - un ramburs poate fi într-un singur decont (index unic);
  - blocare de rând, verificată concurent;
  - `CHECK` pe sumele nenegative.

**Comisionul**
- Nu se scade din decont: se facturează lunar, ca acum (Model B). Pro și Business: 0%; Basic: politica actuală.

**Transportul**
- AWB pe contul Artfest: transportul plătit de client rămâne la Artfest, care plătește factura Sameday.
- Plată cu card, transport al furnizorului și AWB pe contul Artfest: costul raportat la AWB intră în `vendor_cost_ledger`, ca tipul nou `COURIER_ADVANCED`, cu responsabil nestabilit și fără reținere.
- Tipuri noi de cost: `COURIER_RETURN`, `COURIER_SURCHARGE`, `COURIER_ADVANCED`, prin funcția `recordCourierCost`.

**Rute**
- Admin, `/api/admin/cod-settlements`: sincronizare, import borderou, confirmare bancară, operațiile pe decont.
- Furnizor, `/api/vendor/cod-settlements`: doar citire.
- Panoul `CodSettlementsPanel` apare în Admin > Facturare și în pagina de facturi a furnizorului; e ascuns cât timp mecanismul e oprit.

**Domeniul propriu**
- Comutatorul `STOREFRONT_SAMEDAY_ENABLED` e implicit oprit și cere plasarea comenzilor pornită.
- Cât e oprit, alegerea Sameday trimisă direct la plasare e refuzată cu 409.
- Calculul livrării e același ca în marketplace (`quoteShipping`), deci moștenește protecțiile:
  - curierul propriu al furnizorului rămâne disponibil;
  - Sameday indisponibil nu e înlocuit pe tăcute;
  - fără anulări de comenzi și fără schimbări automate de tarif;
  - protecția contra AWB-urilor duplicate e comună.

**Indisponibilitate**
- Tracking-ul păstrează ultimele evenimente confirmate.
- Rambursurile avansează doar pe date importate și confirmate. O pană a Sameday sau a reconcilierii nu face nimic disponibil.

### Comutatoare (toate oprite)

- `COD_SETTLEMENT_ENABLED=true`, împreună cu `COD_SETTLEMENT_START_AT`. Fără dată validă rămâne oprit. Se aplică doar AWB-urilor create după data de început, deci istoricul rămâne neatins.
- `STOREFRONT_SAMEDAY_ENABLED=true`.
- Regula `cod-2027-draft` este neaprobată.

### Teste

- `codSettlement.pg.test.js`: 5/5 pe PostgreSQL temporar (opt-in `COD_SETTLEMENT_PG_URL`).
- Teste pure și de checkout pe domeniul propriu, costuri și curierat: 31/31.
