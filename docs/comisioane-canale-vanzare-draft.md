# Comision pe canal de vânzare + participare opțională în marketplace — TEXTE PROPUSE (DRAFT)

> **Status: draft, nepublicat, neaprobat.** Nimic din acest document nu apare încă în aplicație ca text
> comercial sau juridic. Politica `2027-02-channel` este pregătită în cod, dar **neactivată** (nici DEV,
> nici producție). Data intrării în vigoare **nu este stabilită**; se completează doar după aprobare.
> Procentele de mai jos sunt cele din `backend/src/config/commissionPolicy.js` (`CHANNEL_PLAN_COMMISSIONS`).

## 1. Carduri abonamente

**Basic — Gratuit**
- Vinzi în Artfest Marketplace, fără abonament.
- 5% comision în Artfest Marketplace.

**Pro — 149 lei / lună** (sau 1.490 lei / an)
- Magazinul tău pe domeniul propriu.
- 0% comision pe domeniul propriu.
- 5% comision în Artfest Marketplace, dacă alegi să vinzi și acolo.
- Alegi pentru fiecare magazin dacă apare în marketplace.

**Business — 299 lei / lună** (sau 2.990 lei / an)
- Tot ce include Pro, pentru până la 3 magazine.
- 0% comision pe domeniul propriu, 5% în Artfest Marketplace.
- Poți ascunde mențiunea „Tehnologie oferită de Artfest” din magazinul tău.

*(Oferta de 99 lei pentru primii 20 de furnizori rămâne exact cum este; textul ei nu se schimbă aici.)*

## 2. Comparația planurilor

| | Basic | Pro | Business |
|---|---|---|---|
| Comision în Artfest Marketplace | 5% | 5% | 5% |
| Comision pe domeniul propriu | — | 0% | 0% |
| Comision pe comenzile proprii introduse manual | 0% | 0% | 0% |
| Magazin pe domeniul propriu | — | da | da (până la 3) |
| Participare în marketplace | da | la alegere, per magazin | la alegere, per magazin |
| Mențiunea „Tehnologie oferită de Artfest” | — | afișată discret | poate fi ascunsă |

## 3. „Canale de vânzare” (Setări → Marketplace și magazine)

**Titlu:** Canale de vânzare

**Introducere:** Alegi, pentru fiecare magazin, dacă vinde și în Artfest Marketplace. Domeniul propriu și
marketplace-ul pot funcționa împreună sau separat.

**Stări:**
- Vizibil în marketplace
- Nu participă în marketplace (alegerea ta)
- În evaluare la echipa Artfest
- Nu este disponibil în marketplace

**Dialog de confirmare — „Retragi «{magazin}» din Artfest Marketplace?”**
- Magazinul și produsele lui nu vor mai apărea în marketplace: căutare, categorii, recomandări, pagina
  principală, colecții și feed-uri.
- Continui să vinzi pe domeniul tău, cu comision 0% pe comenzile de acolo.
- Comenzile deja plasate, facturile și încasările nu se schimbă.
- Produsele, categoriile, designul și Store Builder rămân la fel; poți reveni oricând cât magazinul este eligibil.

Butoane: „Renunță” / „Da, retrage din marketplace”.

**Când retragerea nu e posibilă:** „«{magazin}» nu poate fi retras acum din marketplace. Magazinul are
promovări sau colaborări în curs care se bazează pe prezența lui în Artfest Marketplace. Nu le oprim și nu le
modificăm automat; contactează echipa Artfest ca să stabilim împreună pașii.” Urmează lista exactă (tip, nume,
data de încheiere), mențiunea „Campaniile încheiate și colaborările finalizate nu blochează retragerea.” și
butonul „Contactează echipa Artfest”.

Blochează doar: Produsul zilei / Artizanul săptămânii în curs sau programate; campaniile active și neîncheiate
cu produse din magazin; promoțiile Artfest (colecții cu reducere) active; colaborările Artfest Creators
acceptate / în lucru / cu conținut trimis; colecțiile active ale influencerilor cu produse din magazin;
reclamele Artfest active care trimit spre magazin sau produsele lui.

## 4. Condițiile comisionului (pentru termenii furnizorilor — necesită revizuire juridică)

1. Comisionul Artfest depinde de abonament și de **canalul în care este plasată comanda**: în Artfest
   Marketplace sau pe domeniul propriu al magazinului.
2. Canalul este stabilit de platformă la plasarea comenzii, după locul plasării, nu după sursa de trafic.
   Linkurile, codurile, colecțiile și campaniile proprii nu schimbă canalul.
3. Comenzile proprii primite în afara marketplace-ului și introduse manual de furnizor în panoul de
   administrare nu au comision Artfest (0%, pe orice plan, inclusiv Basic). *(decizie comercială confirmată
   2026-12-17)* O comandă plasată în marketplace sau rezultată din acceptarea unei oferte în marketplace nu
   poate fi reclasificată drept comandă manuală, iar canalul și comisionul unei comenzi existente nu se modifică.
4. Baza de calcul, TVA, transportul, retururile și reducerile urmează regulile existente, neschimbate.
   Costurile transportului și ale procesării plăților sunt separate de comisionul Artfest.
5. Procentul se fixează la plasarea comenzii. Schimbarea abonamentului sau a politicii nu modifică
   comenzile deja plasate; retururile folosesc valorile comenzii originale.
6. Politica se aplică doar comenzilor plasate de la data intrării în vigoare: **[dată de stabilit]**.

## 5. Participarea opțională în marketplace

Cu Pro sau Business, alegi pentru fiecare magazin eligibil dacă apare în Artfest Marketplace. Eligibilitatea
pentru marketplace o stabilește în continuare echipa Artfest; alegerea ta nu poate face vizibil un magazin
neeligibil sau suspendat. Retragerea nu afectează comenzile plasate, facturile, încasările, produsele sau
magazinul de pe domeniul propriu. Poți reveni oricând în marketplace, cât timp magazinul este eligibil.

## 6. Revenirea pe Basic

La anularea abonamentului, pentru magazinele retrase din marketplace:

> „Magazinul «{magazin}» nu apare acum în Artfest Marketplace. Ce se întâmplă pe Basic?”
> - **Continuă să vinzi gratuit pe Artfest:** produsele revin în marketplace din acest moment, cu comision 5%
>   pe comenzi.
> - **Păstrează magazinul nepublicat:** rămâne în afara marketplace-ului; îl poți readuce oricând din
>   Setări → Marketplace și magazine.

Fără o alegere explicită, preferința rămâne neschimbată (magazinul nu revine automat în marketplace).
La expirarea abonamentului, magazinul de pe domeniul propriu este suspendat după regulile existente;
datele, produsele și comenzile rămân accesibile în panou. La reactivare nu se acordă automat un domeniu nou.
