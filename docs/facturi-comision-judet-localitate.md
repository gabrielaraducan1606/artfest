# Facturile de comision: lipsesc județul și localitatea clientului

Stare: **problemă identificată, NEremediată** (2026-12-17). Facturile de comision nu au fost modificate,
la cererea explicită a proprietarului. Remedierea cere aprobare separată.

## Ce se întâmplă acum

`backend/src/services/vendorCommissionInvoiceService.js` emite factura de comision prin
`createSmartBillInvoice` (`backend/src/lib/smartbill.js`) cu datele clientului din `VendorBilling`:

| Câmp SmartBill | Valoare trimisă |
|---|---|
| `name` | `companyName` / `vendorName` / `contactPerson` / `displayName` |
| `vatCode`, `regCom` | `cui`, `regCom` |
| `address` | `address` (text liber, un singur câmp) |
| `city` | **gol** (`client.city` nu este transmis de serviciu) |
| `county` | **lipsește** din payload |
| `country` | `"Romania"` |

PDF-urile locale (`backend/src/routes/vendorInvoices.js`) afișează tot doar adresa text.

## De ce contează

Pentru clienții din România, e-Factura (RO e-Factura / SmartBill) cere județul și localitatea ca
elemente separate ale adresei clientului; pentru București, localitatea este sectorul („Sector 1”–„Sector 6”).
Facturile de abonament le trimit deja (`subscriptionInvoices.js`, județul fără diacritice).
Facturile de comision pot fi respinse sau pot necesita corecturi manuale în SmartBill.
Efectul exact în contul SmartBill al platformei (validare la emitere sau doar la transmiterea în
SPV) nu a fost verificat: nu s-a făcut niciun apel real.

## Ce există deja pentru remediere

Din 2026-12-17 (migrația `20261217120000_vendor_billing_county_city`, neaplicată în producție),
`VendorBilling.county` și `VendorBilling.city` sunt sursa unică pentru județ / localitate, completate
din „Setări → Date facturare” (opționale la salvare; obligatorii doar la o achiziție nouă de abonament plătit).

## Propunere (de aprobat separat)

1. În `vendorCommissionInvoiceService.js`, payload-ul clientului primește `county` (fără diacritice,
   ca la abonamente) și `city` din `VendorBilling`; `smartbill.js` transmite `county` când există.
2. Dacă lipsesc: factura NU se blochează automat (furnizorii existenți nu au încă aceste date);
   varianta de ales: emitere ca acum + marcaj pentru Admin, sau amânare până la completare.
3. Facturile deja emise și datele trimise către SmartBill rămân neschimbate.
4. Verificare: emitere simulată (fără SmartBill real) pentru SRL, PFA, Creator Independent și București.
