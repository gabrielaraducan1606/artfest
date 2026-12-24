# Conturi de client pentru magazinele independente (Business)

Stare: implementat local, neactivat în producție. Migrația `20261222140000_storefront_customer_accounts` NU este aplicată.
Documentul descrie funcționarea tehnică. **Nu stabilește rolurile juridice și nu modifică documentele legale.**

## 1. Ce face

- Clientul își creează cont **pe domeniul magazinului**: înregistrare, confirmarea emailului, autentificare, deconectare, resetare și schimbare parolă, profil, adrese salvate, comenzile lui și starea lor, descărcarea facturilor.
- Comanda fără cont rămâne disponibilă și funcționează exact ca înainte.
- Emailurile contului poartă identitatea magazinului (numele magazinului în antet și la expeditor, aceeași adresă tehnică autorizată ca emailurile comenzilor de pe site-ul propriu).
- Vânzătorul vede în dashboard „Clienții mei”, pe fiecare magazin: nume, contact, data înregistrării, numărul și valoarea comenzilor (fără anulări, minus rambursările reușite), data ultimei comenzi și istoricul comenzilor.

## 2. Izolare

| Regulă | Cum este asigurată |
|---|---|
| Fiecare magazin are propria bază de clienți | `StorefrontCustomer` e unic pe (`serviceId`, email normalizat). Același email înseamnă conturi distincte în magazine diferite. |
| Conturile nu sunt conturi Artfest Marketplace | Tabel separat. `User` nu este citit și nu este modificat. |
| Sesiuni separate | Cookie `sf_customer`, host-only (doar domeniul magazinului), httpOnly, SameSite=Lax. JWT semnat cu o cheie **derivată** (HMAC din `JWT_SECRET`), cu audiență proprie și legat de magazin (`sid`). Tokenul marketplace nu este acceptat aici, iar tokenul clientului nu este acceptat de marketplace. |
| Niciun client nu vede datele altuia | Comenzile se citesc doar după `storefrontCustomerId` = clientul sesiunii, plus verificarea că expedierea aparține magazinului. |
| Vânzătorul nu vede clienții altui vânzător | Fiecare interogare filtrează după `vendorId`. Magazinul cerut trebuie să fie al vânzătorului. |
| Comenzile istorice nu se asociază după email | Doar comenzile plasate **autentificat**, după activare, primesc `storefrontCustomerId`. |

## 3. Planuri

| Situație | Comportament |
|---|---|
| Business activ (inclusiv perioada de grație) | Funcționare completă. Comenzile noi se leagă de cont. |
| Business → Pro (magazinul rămâne publicat) | Nu se pot crea conturi noi. Clienții existenți se autentifică și își văd comenzile, facturile și documentele. Comenzile noi se plasează fără cont. Comenzile în curs nu sunt afectate. |
| Business → Basic (magazinul nu mai e publicat sau domeniul e deconectat) | Datele rămân. Documentele istorice sunt accesibile pe domeniul Artfest, la `/documente-magazin`: clientul își introduce emailul și primește un link valabil 60 de minute, numai pentru conturile cu email confirmat. |
| Revenire pe Business | Conturile și sesiunile valabile funcționează din nou, fără nicio migrare de date. |

Comutatoare:
- backend `STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED`: `true` sau `false`; nesetat înseamnă pornit doar local și **oprit pe serverele publicate**;
- frontend `VITE_STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED=1`: meniul „Clienții mei”; implicit doar în dev.

## 4. Cererile persoanelor vizate (implementare tehnică)

- **Acces:** „Descarcă datele mele” exportă în JSON datele contului, adresele și lista comenzilor.
- **Rectificare:** clientul își modifică singur numele, telefonul și adresele. Datele din comenzile deja plasate (adresa de livrare, datele de facturare) nu se modifică din cont, pentru că fac parte din documente emise.
- **Ștergere:** cu parola contului. Se șterg adresele și tokenurile. Contul este anonimizat: email `deleted-<id>@deleted.local`, nume „Cont șters”, telefon și parolă eliminate, status `DELETED`, sesiunile invalidate. **Comenzile și facturile rămân**, fără legătură cu un cont activ. Același email se poate înregistra din nou, ca un cont nou.
- Parolele se păstrează doar ca hash bcrypt. Tokenurile din emailuri se păstrează doar ca hash SHA-256, cu expirare și o singură utilizare (verificare și resetare).

## 5. Roluri posibile (de stabilit de un specialist; nu sunt decise aici)

| Variantă | Vânzătorul | Artfest |
|---|---|---|
| A | operator pentru datele clienților magazinului său | persoană împuternicită (găzduire, autentificare, emailuri, plăți) |
| B | operatori asociați pentru anumite prelucrări (ex. plata prin contul Artfest, emailurile trimise prin platformă) | operatori asociați |
| C | operator | operator separat pentru propriile scopuri (securitate, prevenirea fraudei, obligații fiscale proprii) |

Întrebări deschise, pentru decizia juridică:
- cine răspunde la cererile persoanelor vizate și în ce termen; cine ține evidența;
- durata de păstrare a conturilor inactive și a datelor din comenzi;
- textul acceptat la înregistrare (acum: „termenii și politica de confidențialitate ale magazinului”) și unde se publică;
- dacă este necesar un acord de prelucrare (DPA) între Artfest și vânzători.

## 6. Date tehnice

- **Tabele noi:** `StorefrontCustomer`, `StorefrontCustomerToken`, `StorefrontCustomerAddress`.
- **Coloană nouă:** `Order.storefrontCustomerId`, opțională, NULL pentru toate comenzile existente; fără FK.
- **Rute:**
  - `/api/storefront/account/*` (domeniul magazinului, `?host=`);
  - `/api/store-customer-documents` (domeniul Artfest, token în antetul `X-Documents-Token`);
  - `/api/vendors/me/store-customers` (vânzătorul autentificat).
- **Limitări pe IP:** autentificare 20 de cereri la 15 minute; emailuri 10 pe oră; citire 120 la 10 minute.
