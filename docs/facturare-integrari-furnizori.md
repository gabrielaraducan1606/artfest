# Facturare: corecturi tehnice și arhitectura integrărilor furnizorilor

Stare: 2026-12-21, local și necomis, fără migrații. Integrările externe sunt doar **propuse**; nu e implementat nimic din ele.

## 1. Corecturi tehnice (implementate)

### Factura de comision Artfest → furnizor (`services/vendorCommissionInvoiceService.js`)

**Rezervarea, înainte de SmartBill.** Rândul `Invoice` intră ca `DRAFT`, cu număr provizoriu `PENDING-…` și `providerStatus = ISSUING`. Rezervarea ocupă constrângerea existentă `vendor_monthly_invoice_unique`. Astfel, o a doua cerere (simultană, dublu click sau reîncercare) nu mai emite nimic.

**Emiterea** folosește endpointul și clasificarea erorilor de la abonamente (`issueSmartBillInvoice`, `POST /invoice/v2`):

| Rezultatul SmartBill | Ce se întâmplă |
|---|---|
| `not_sent` / `rejected` | Factura sigur nu există. Rezervarea trece în `NOT_SENT`, iar Adminul poate reîncerca pe același rând. |
| `unknown` (timeout, 5xx, fără număr) | Rezervarea trece în `NEEDS_REVIEW`. Nu se emite nimic nou. |
| Proces oprit în timpul emiterii (peste 10 minute) | `NEEDS_REVIEW` |
| Factură emisă, dar nesalvată | `NEEDS_REVIEW`, cu răspunsul SmartBill păstrat |

**Decizia Admin**, prin `POST /api/admin/billing/commission-invoices/:id/resolve`:
- `not_issued`: Adminul a verificat în SmartBill că factura nu există. Rezervarea trece în `NOT_SENT`.
- `issued` + serie și număr: factura e citită din SmartBill (`paymentstatus`). E acceptată doar dacă există și are același total; altfel nu se schimbă nimic.

**Date și reguli neschimbate:**
- Județul și localitatea se trimit din `VendorBilling` (aceeași sursă ca la abonamente). Fără ele, factura nu se emite (`billing_locality_missing`) și nu se face nicio rezervare.
- TVA, formule, perioadă, comision `2027-03-final` și regula „fără sume datorate nu se emite”: neschimbate.
- Facturile deja emise nu sunt atinse.
- Furnizorul nu vede rezervările (`DRAFT`) în listă, PDF, plată sau sumar.

### Factura furnizor → client (`services/vendorClientInvoices.js`)

**Ciornă și factură emisă:**
- `action: "draft"` salvează o ciornă editabilă, cu număr provizoriu `CIORNA-<comandă>`.
- `action: "issue"` emite factura. Este și valoarea implicită, ca înainte.
- O factură emisă (inclusiv toate cele istorice) nu mai poate fi rescrisă: răspunsul e 409 `invoice_already_issued`.

**Numerotarea:**
- E serializată per furnizor, printr-un lock tranzacțional.
- Continuă de la **cel mai mare** număr existent cu prefixul `AF-<an>-` (înainte: ultimul creat).
- Nimic nu se renumerotează.
- Un număr introdus manual care există deja e refuzat.

**Clienții:**
- Cu cont: văd doar facturile emise.
- Fără cont (marketplace și domeniu propriu): `GET /api/guest/orders/:id/invoices/:invoiceId/pdf?token=…`, cu același cod de acces ca vizualizarea comenzii. Doar facturile comenzii autorizate; tokenurile de plată sau avans nu dau acces. Vizualizarea comenzii fără cont listează facturile emise.

**Izolare:** furnizorul ajunge doar la comenzile lui (`findShipmentByOrderRef` cu `vendorId`), iar clientul doar la comanda lui.

**Interfață:** butoane „Salvează ciorna” și „Emite factura”; factura emisă e afișată doar pentru citire.

### Ce NU există (constatat)

**Încărcarea unei facturi emise într-un program extern** nu există pentru facturile furnizor → client; există doar la influenceri. Nu am construit-o acum: un PDF de factură conține date personale, iar bucketul privat R2 nu e gata (`private-r2-bucket-plan`). Face parte din arhitectura de la secțiunea 2, ca furnizorul „Extern”.

## 2. Arhitectura comună propusă (NEIMPLEMENTATĂ)

### Principii

1. **Contul SmartBill al Artfest rămâne separat**, numai pentru serviciile platformei: abonamente, comision și, ulterior, transport și servicii. Nu se amestecă niciodată cu conturile furnizorilor.
2. Furnizorul își conectează **contul propriu** sau alege **„Extern”** (fără API: emite în programul lui și încarcă PDF-ul).
3. Interfața furnizorului e una singură. Diferențele dintre programe se văd ca **capabilități** declarate, nu ca presupuneri.
4. Facturarea nu blochează plasarea comenzilor și nu depinde de Stripe sau Sameday: emiterea e o cerere din coadă, separată de comandă.

### Modelul (migrație necesară, de aprobat)

| Element | Rol |
|---|---|
| `VendorInvoicingConnection` | `vendorId`, `provider` (SMARTBILL / OBLIO / FGO / FACTURIS / EXTERNAL), credențiale criptate, firma aleasă (CIF), seria, `mode` (MANUAL / AUTO, implicit MANUAL), `status` (ACTIVE / INVALID / DISCONNECTED), ultima verificare |
| `InvoiceIssueRequest` | Comanda + furnizorul + documentul cerut (factură / storno); stări PENDING → ISSUING → ISSUED / NOT_SENT / NEEDS_REVIEW (ca la abonamente); cheie de idempotență; `attempts`, `nextAttemptAt` |
| `Invoice` | Rămâne documentul unic. Se adaugă `provider` EXTERNAL / OBLIO / FGO / FACTURIS (enum), `efacturaStatus` și legătura storno → factura inițială |

**Credențiale:**
- Criptate cu cheia existentă `INTEGRATION_CREDENTIALS_KEY`, ca la sincronizarea magazinelor externe.
- Nu sunt returnate niciodată în API sau în jurnale.
- Pot fi citite doar de worker.

### Adaptorul (o interfață, capabilități explicite)

```
capabilities: { listCompanies, listSeries, issue, idempotencyKey, lookupAfterTimeout,
                pdf, cancel, storno, partialStorno, efacturaSend, efacturaStatus, webhooks }
verifyConnection() -> firma/firmele disponibile
listSeries(cif)
issue(document, { idempotencyKey })  -> { series, number, providerId } | eroare { outcome: not_sent|rejected|unknown }
findIssued(document, { idempotencyKey }) -> factura | null | "unsupported"
getPdf(ref) ; storno(ref, lines?) ; efacturaStatus(ref)
```

### Ce spune documentația oficială (citită pe 2026-12-21)

| | SmartBill | Oblio | FGO | Facturis Online |
|---|---|---|---|---|
| Documentație | Pagina API (api.smartbill.ro) se încarcă doar în browser, nu a putut fi citită. Accesul API se cere la vreauapi@smartbill.ro. | Citită integral (oblio.eu/api) | Inaccesibilă (api.fgo.ro: 403); accesul API depinde de abonament (fgo.ro/integrari-terte) | Citită parțial (facturis-online.ro/apidoc) |
| Autentificare | Email + token (cum folosește deja Artfest) | OAuth2 `client_credentials`: email + secret din „Setări > Date cont”; token valabil 3600 s | necunoscut | APIkey + utilizator + parolă, în corpul cererii |
| Mai multe firme | Prin `companyVatCode`; multi-firmă de confirmat | Da: `GET /nomenclature/companies`, apoi `cif` pe fiecare cerere | necunoscut | Câmpul `c` (CIF); multi-firmă nedocumentat |
| Serii | De confirmat | `GET /nomenclature/series` | necunoscut | Nedocumentat ca listă; numerotare automată dacă seria lipsește |
| Idempotență | Nu există (de aceea există `NEEDS_REVIEW`) | `idempotencyKey` la creare | necunoscut | `unique_id_insert`; duplicatul e respins cu eroarea 2056 |
| Căutare după timeout | Doar după serie + număr (`paymentstatus`) | Listă cu filtre (fără filtru după cheie) | necunoscut | Nedocumentată |
| Storno | De confirmat | `referenceDocument` + `refund: 1`; parțial cu cantități negative | necunoscut | Nedocumentat (doar anulare prin status) |
| Anulare / ștergere | De confirmat | cancel / restore; ștergere doar a ultimului document din serie | necunoscut | Anulare prin status `Anulata` |
| PDF | `/invoice/pdf` | Link în răspuns / `GET /docs/invoice` | necunoscut | PDF binar (`FacturiHtml`) |
| e-Factura | Din aplicație; prin API de confirmat | `POST /docs/einvoice`; stare cu coduri -1 / 0 / 1 / 2; webhooks | necunoscut | Stare actualizată automat (`facturi_status_efactura`), valori nedocumentate |
| Limite | De confirmat | 30 de cereri / 100 s la emitere; 30 / 10 s în rest | necunoscut | Nedocumentate |
| Mediu de test | Nedocumentat | Nedocumentat | necunoscut | Nedocumentat |

### Regula pentru rezultate incerte (comună)

- **Cu cheie de idempotență** (Oblio, Facturis): după `unknown`, reîncercarea **cu aceeași cheie** e sigură: emite o dată sau e respinsă ca duplicat. Un duplicat respins (Facturis 2056) trece în `NEEDS_REVIEW` până găsim numărul.
- **Fără cheie** (SmartBill): `NEEDS_REVIEW` și decizia furnizorului sau a Adminului, exact ca la factura de comision.
- **„Extern”**: nu există emitere. Furnizorul încarcă PDF-ul, plus seria și numărul, într-o stocare privată.

### Ordinea propusă

1. Bucketul privat pentru documente, plus furnizorul „Extern” (încărcare PDF, serie și număr). Funcționează pentru orice furnizor, fără API.
2. Oblio: are cea mai completă documentație publică (idempotență, multi-firmă, storno, e-Factura).
3. SmartBill pentru furnizori, după confirmarea API-ului (multi-firmă, storno, e-Factura).
4. FGO, după obținerea documentației (api.fgo.ro/docs sau suport@fgo.ro).
5. Facturis Online, ulterior.

**Emiterea automată** rămâne OPRITĂ până la aprobare, pentru fiecare furnizor separat (`mode = AUTO`).

**Transmiterea în e-Factura** se face doar prin programul furnizorului, niciodată de Artfest în numele lui, fără aprobare.

## Implementare (2026-12-21, local, necomis)

**Migrație NEAPLICATĂ:** `20261221160000_vendor_invoicing_settings` (InvoiceProvider += EXTERNAL, OBLIO; tabela VendorInvoicingSettings). Testată doar pe PostgreSQL temporar local. Fără ea, secțiunea „Programul de facturare” nu apare (503 tratat).

**Configurare necesară:**
- `R2_PRIVATE_BUCKET_NAME`: bucket R2 FĂRĂ domeniu public. Fără el, încărcarea facturilor este refuzată (503); nu se folosește bucket-ul public.
- `INTEGRATION_CREDENTIALS_KEY`: cheia de criptare a credențialelor. Fără ea, conectarea Oblio este refuzată (503).

**Ce există:**
- Încărcare factură PDF emisă în alt program (toate planurile): `POST /api/vendor/orders/:id/invoice/external`. Se verifică conținutul PDF, limita de 10 MB, că numărul nu e dublat și că nu există deja o factură emisă (nu se înlocuiește). Fișierul stă în stocarea privată și se servește doar prin rutele autorizate (furnizor, client logat, comandă fără cont, domeniu propriu cu X-Order-Token).
- Setări → Date facturare → „Programul de facturare”: Extern / Oblio (Pro, Business); SmartBill, FGO și Facturis Online apar „în pregătire”.
- Oblio: conectare verificată, cheie criptată, firmă + serie, emitere MANUALĂ din ciornă (idempotencyKey `artfest-<id>`, sendEmail 0, useStock 0), PDF copiat în stocarea privată, citirea stării e-Factura. Storno: doar cererea pregătită, fără rută. Fără emitere automată și fără transmitere în SPV.
- Admin → Facturare: „Facturi de comision de verificat”: asocierea verifică seria, unicitatea, CUI-ul sau numele clientului, referința din Observații (sau confirmarea perioadei la emiterile vechi) și totalul.

**Limite:**
- La facturile încărcate, totalul este cel declarat (brut), fără defalcarea TVA.
- Unicitatea numărului este pe furnizor, fără serie: același număr în altă serie este refuzat.
- SmartBill nu expune clientul și perioada unei facturi prin API; Adminul le atestă.
