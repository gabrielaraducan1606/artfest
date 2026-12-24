# Artfest Studio - arhitectură propusă (NEaprobată, amânată după deploy)

Stare (2026-12-24): doar propunere. Decizia utilizatorului: prioritate are publicarea controlată a
funcționalităților Artfest existente. NU se reorganizează depozitul, NU se implementează site-urile de
prezentare și NU se modifică arhitectura abonamentelor până la o aprobare separată.

## Obiectiv
- artfest.ro: marketplace handmade + evenimente.
- artfeststudio.ro (ulterior): magazine online independente și site-uri de prezentare pentru toate industriile.
- Până atunci, furnizorii folosesc serviciile existente din Artfest, fără pierderi.

## Ce există deja (pregătit local)
- Adrese individuale Artfest Studio: `STOREFRONT_ARTFEST_HOST_SUFFIX` (backend), oprite când variabila lipsește;
  pagina publică, checkout-ul, conturile clienților și CORS folosesc aceeași rezolvare
  (`services/storefront/artfestStoreAddress.js`).
- Mențiunea Artfest: niciuna la Pro / Business plătit; „Creat cu Artfest” fără plan plătit.
- Domenii incluse: o achiziție plătită de Artfest pe drept, pe toată durata contului
  (`domainRules.includedPurchaseDecision`).

## Structura propusă a depozitului (de aprobat)
```
artfest/
  backend/          un singur API; codul Studio separat în backend/src/studio/
  frontend/         artfest.ro: marketplace + panoul furnizorului + Admin (comun)
  studio/web/       frontend Studio, cu posibil proiect Vercel propriu (Root Directory = studio/web)
  packages/         cod comun: Store Builder, aplicația magazinului, componente
```
Mutarea în `packages/` se face treptat, câte o funcționalitate. La început Studio poate importa din `frontend/`
(alias Vite), fără duplicare și fără schimbarea deploy-ului actual.

## Backend și deploy
- Un singur backend; o variabilă `APP_ROLE` (all | marketplace | studio) ar permite ulterior un al doilea
  serviciu Render din același cod.
- Joburile programate și webhookurile Stripe rulează pe UN singur serviciu (variabilă dedicată), ca să nu se
  execute de două ori. Înainte de separare: verificare job cu job a cheilor anti-duplicare (facturi, ledger,
  emailuri, plăți).

## Baza de date
- Neon comun. Tabelele Studio cu nume proprii, dependente doar de Vendor / User, ca să poată fi mutate ulterior.
- Domeniile furnizorilor și tot istoricul rămân neatinse.

## Abonamente simultane (blocajul principal)
- Azi: un singur plan efectiv per furnizor (`services/effectivePlan.js`).
- Propunere: câmp nou pe `VendorSubscription`, tipul serviciului (magazin online | site de prezentare); planul
  efectiv se calculează separat pe fiecare tip; rândurile existente primesc „magazin online”. Fiecare tip are
  abonamentul Stripe propriu. Necesită migrație.

## Conturi pe ambele platforme
- Același User / Vendor. Cookie-ul de autentificare e legat de domeniu: pe artfeststudio.ro, fie autentificare
  separată cu același cont, fie transfer securizat de sesiune (decizie de securitate).

## Decizii deschise
1. Structura `studio/web` + `packages/` și mutarea treptată.
2. Câmpul „tipul serviciului” pe abonament.
3. Autentificarea pe artfeststudio.ro.
4. Serviciul care rulează joburile și webhookurile.
5. Tipul de serviciu „site de prezentare” introdus prin migrație (nu prin seed).
6. Domeniul principal artfeststudio.ro: tratarea ca pagină Studio, nu ca adresă de magazin.
