# PROIECT NEPUBLICAT: comision unic pe abonament (Basic 5%, Pro 0%, Business 0%)

Document de lucru din 2026-12-11, pentru verificare juridică și contabilă. Nu este servit de site și nu
înlocuiește niciun document în vigoare (`legal/docs/vendor_terms/v2.md` rămâne neschimbat).
Implementarea tehnică: politica `2027-01-flat` (`backend/src/config/commissionPolicy.js`), OPRITĂ până la
salvarea unei date de intrare în vigoare (`backend/scripts/commissionPolicyActivation.mjs`).

## Înainte de activarea în producție

1. Verificare juridică a textelor de mai jos și publicarea unei versiuni noi (`vendor_terms` v3), fără
   modificarea versiunii v2.
2. Notificarea vânzătorilor pe suport durabil cu cel puțin 15 zile înainte de intrarea în vigoare
   (Acordul vânzători, Secțiunea 41; Regulamentul (UE) 2019/1150). Data de intrare în vigoare din script
   trebuie să fie aceeași cu data din notificare.
3. Contabilul: facturile de comision pe Basic la 5%; pe Pro / Business nu se emit facturi cu valoare zero;
   tratamentul sumelor datorate de Artfest vânzătorului din reducerile finanțate de Artfest (vezi „Puncte
   deschise”).
4. Abia apoi: rularea scriptului de activare pe producție, cu data anunțată.

## Modificări propuse (față de v2)

### 16.2 (înlocuiește textul actual)

> 16.2. Comisionul Artfest depinde exclusiv de Planul Vânzătorului, valabil la momentul plasării Comenzii:
> Basic — 5%; Pro — 0%; Business — 0% din valoarea eligibilă a Produselor. Comisionul nu depinde de
> proveniența Clientului (Platformă, link, domeniu sau Magazin propriu, cod de reducere, Colecție, campanie,
> recomandare ori altă sursă de trafic). În comenzile cu mai mulți Vânzători, Comisionul se calculează separat
> pentru fiecare Vânzător, cu procentul Planului său.

### 16.4 (înlocuiește ultima liniuță)

> reducerile finanțate de Vânzător diminuează baza Comisionului;
> reducerile finanțate de Artfest nu diminuează suma cuvenită Vânzătorului: Vânzătorul primește suma pe care
> ar fi primit-o fără reducerea respectivă, iar diferența este suportată de Artfest.

### 16.10 (nou)

> 16.10. Procentul Comisionului se stabilește și se înregistrează la plasarea fiecărei Comenzi. Schimbarea
> ulterioară a Planului (upgrade, downgrade, expirare, plată eșuată) nu modifică Comisionul Comenzilor deja
> plasate. Retururile și rambursările folosesc valorile înregistrate pentru Comanda originală. Pentru Planurile
> cu Comision 0% nu se emit facturi de Comision cu valoare zero. Costurile transportului, ale procesării
> plăților și ale altor servicii sunt separate de Comision.

### 16.11 (nou, regula tranzitorie)

> 16.11. Prezenta structură se aplică Comenzilor plasate începând cu [DATA INTRĂRII ÎN VIGOARE]. Comenzile
> plasate anterior rămân guvernate de Comisionul înregistrat la plasarea lor.

### 13.3

> 13.3. Costurile de transport, Comisionul aplicabil și starea de livrare sunt urmărite distinct pentru fiecare
> Componentă.

(se elimină „comisionul de campanie/recomandare”)

### 23.6

> 23.6. Reducerile acordate prin coduri finanțate de Vânzător diminuează baza Comisionului pentru Componenta
> respectivă; reducerile finanțate de Platformă nu diminuează suma cuvenită Vânzătorului (Secțiunea 16.4).

### 23.7

Se păstrează cele două moduri ale codului, dar se elimină „sunt tratate ca vânzări proprii (Secțiunea 16.2)” și
„pentru Produsele proprii vânzarea este tratată ca vânzare proprie”. Text nou pentru final:

> Utilizarea codului nu modifică Comisionul, care rămâne cel al Planului Vânzătorului (Secțiunea 16.2).

### 24.5 (înlocuiește)

> 24.5. Vânzările proprii prin Colecție. Pentru Produsele proprii ale Vânzătorului cumpărate prin Colecție se
> aplică Comisionul Planului Vânzătorului (Secțiunea 16.2). Atribuirea către Colecție se păstrează pentru
> statistici.

### 26.2 (ultima propoziție)

> Remunerația Vânzătorului-promotor se calculează din Comisionul net Artfest aferent Componentei; dacă
> Vânzătorul care vinde Produsul are un Plan cu Comision 0%, nu se naște remunerație de recomandare.

## Puncte deschise (decizie comercială / juridică)

- **Reduceri finanțate de Artfest pe Pro / Business:** comisionul e 0%, deci reducerea Artfest nu mai poate fi
  compensată din comision. La plata cu cardul vânzătorul primește suma întreagă prin decont; la ramburs suma
  datorată de Artfest apare ca sold negativ, iar factura de comision nu o poate compensa (nu există comision).
  Trebuie stabilit cum se plătește (decont separat, credit, excluderea produselor Pro/Business din reducerile
  finanțate de Artfest).
- **Recomandări (26.2) și influenceri:** fără comision pe Pro / Business, remunerația din comision devine 0.
- **Planurile istorice („premium”, rânduri `*_legacy_*`):** în implementare, rândurile arhivate ale Pro /
  Business primesc procentul Pro / Business; orice alt plan necunoscut primește procentul Basic (5%).
- **Prezentarea comercială:** paginile de abonamente afișează noua structură doar după data de intrare în
  vigoare (până atunci, cea actuală).
