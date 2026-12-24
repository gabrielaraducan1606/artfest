# Abonamente: domenii proprii incluse

Decizii comerciale din 2026-12-09. Documentul NU activează nimic: domeniile, magazinul independent,
limitele și regulile de reînnoire sunt încă neimplementate și apar în interfață „În pregătire”.
Seed-ul, limitele efective, Stripe, regulile abonamentelor și baza de date sunt neschimbate.

## 1. Domenii incluse

| | Basic | Pro | Business |
|---|---|---|---|
| Magazine (propunere, în analiză) | 1 | 1 | maximum 3 |
| Domenii standard .ro incluse | niciunul | 1 | 3, câte unul pentru fiecare magazin |
| Înregistrarea domeniului | – | suportată de Artfest de la prima lună achitată | la fel (vezi §5 pentru acordarea progresivă, în analiză) |
| Reînnoirile anuale | – | suportate de Artfest conform §2 | la fel |

- Domeniul este înregistrat pe numele furnizorului.
- Oferta Pro rămâne: 99 lei/lună în primul an, apoi 149 lei/lună, conform eligibilității promoției
  (`LAUNCH_OFFER` din `backend/src/config/subscriptionPlans.js`).

## 2. Reînnoirea domeniului (DECIS)

Artfest suportă reînnoirea anuală a unui domeniu inclus doar dacă, la data scadenței domeniului:

- **abonament lunar:** abonamentul Pro sau Business a fost **activ și achitat cel puțin 6 luni consecutive**
  înainte de scadență și este activ la scadență;
- **abonament anual achitat:** abonamentul este **activ la scadență** (fără altă condiție de vechime).

Continuitatea:

- o plată eșuată, **recuperată în perioada de grație**, nu întrerupe continuitatea;
- o perioadă fără abonament activ și achitat întrerupe continuitatea; cele 6 luni se numără din nou
  de la reactivare;
- dacă la scadență condiția nu e îndeplinită, Artfest nu plătește reînnoirea. Domeniul este al furnizorului:
  îl poate reînnoi pe cheltuiala lui, altfel expiră. Artfest nu suportă recuperarea unui domeniu expirat.

Exemplu: abonament lunar început pe 1 martie, domeniu înregistrat în martie, scadență în martie anul următor.
La scadență abonamentul are 12 luni consecutive achitate -> reînnoirea e inclusă. Dacă furnizorul a anulat
în iunie și a reactivat în ianuarie, la scadență are doar 2 luni consecutive -> reînnoirea nu e inclusă.

Riscul acceptat: înregistrarea e suportată de la **prima lună achitată**, deci un furnizor poate plăti o singură
lună (99 lei cu oferta) și păstra domeniul pe numele lui pentru primul an. Regula de continuitate protejează
doar reînnoirile.

## 3. Anulare și downgrade (DECIS)

Principiu: **nu ștergem** produse, magazine, comenzi, facturi sau personalizări. Magazinele și produsele din
marketplace-ul Artfest nu sunt afectate de suspendarea magazinelor independente.

| Situație | Magazine independente | Ce rămâne salvat |
|---|---|---|
| Anulare (Pro sau Business) | toate se suspendă după expirarea perioadei achitate | designul, configurația, datele, asocierea domeniului |
| Business -> Pro | furnizorul **alege un magazin independent** care rămâne activ; celelalte se suspendă | la fel, pentru toate |
| Business sau Pro -> Basic | toate se suspendă | la fel |

- Suspendarea se aplică după expirarea perioadei deja achitate pentru planul superior.
- Domeniile magazinelor suspendate rămân ale furnizorului; reînnoirea lor nu mai e suportată de Artfest
  (planul inferior nu le mai include). Domeniul magazinului păstrat activ la Pro rămâne acoperit conform §2.
- Revenirea la un plan care include din nou magazinele reactivează configurațiile salvate; nu acordă domenii noi
  (vezi §4).
- De decis la implementare: ce se întâmplă dacă furnizorul nu alege magazinul la trecerea Business -> Pro
  (propunere: rămâne activ magazinul independent cu cele mai multe comenzi în ultimele 90 de zile, cu notificare
  prealabilă și posibilitatea de a schimba alegerea).

## 4. Schimbarea domeniului (DECIS)

Nu se acordă automat un domeniu nou gratuit când furnizorul:

- își schimbă denumirea magazinului;
- solicită alt domeniu;
- reactivează abonamentul.

Un domeniu nou, solicitat suplimentar, se achită separat. Domeniul inițial rămâne cel acoperit (§2), cât timp
furnizorul îl păstrează.

## 5. Business: acordarea progresivă a celor trei domenii (ÎN ANALIZĂ)

Propunerea analizată:

| Plată | Domenii disponibile |
|---|---|
| Lunar, după prima lună achitată | 1 |
| Lunar, după a doua lună achitată | 2 |
| Lunar, după a treia lună achitată | 3 |
| Anual, după confirmarea plății | 3 |

Analiză:

- **Ce rezolvă:** cel mai mare risc din §2 (plata unei singure luni) se multiplică la Business: fără regula
  progresivă, o lună achitată (299 lei) ar aduce trei domenii înregistrate pe numele furnizorului. Cu regula,
  costul suportat de Artfest crește doar odată cu plățile încasate.
- **Ce înseamnă „lună achitată”:** propunere: o perioadă lunară încasată efectiv (nu doar începută),
  numărată consecutiv; o plată recuperată în perioada de grație contează. După o întrerupere, domeniile deja
  acordate rămân ale furnizorului, iar numărătoarea pentru următorul domeniu reîncepe.
- **Upgrade Pro -> Business:** propunere: lunile consecutive achitate pe Pro contează pentru al doilea și
  al treilea domeniu (domeniul Pro e deja primul). De confirmat.
- **Magazinele:** limita de 3 magazine nu depinde de regula progresivă; doar domeniile se acordă treptat.
  Un magazin Business fără domeniu încă acordat poate funcționa pe o adresă Artfest până la acordare (de stabilit).
- **Comunicare:** dacă se adoptă, textul Business trebuie să spună „până la 3 domenii, acordate treptat
  în primele 3 luni achitate (toate imediat la plata anuală)”. Până la decizie, interfața arată doar
  „Trei domenii standard .ro, câte unul pentru fiecare magazin” cu eticheta „În pregătire”.
- **Implementare:** necesită evidența lunilor achitate per abonament (există deja plățile Stripe înregistrate)
  și o evidență a domeniilor acordate (§7).

## 6. Prezentarea comercială

- Textul beneficiului (Pro, inclus și în Business):
  > Domeniu propriu .ro, găzduire, mentenanță și reînnoire anuală incluse în abonament, conform condițiilor planului.
- Nota „Condițiile domeniilor” (regulile din §1–§4, în patru puncte scurte) apare discret sub planuri, același text în:
  Setări -> Abonament, pasul 3 al înregistrării (`/onboarding`) și pasul 3 al explorării
  (`/vendor/servicii-si-abonamente`).
- Sursa unică a textelor: `frontend/src/pages/Vendor/Subscription/subscriptionPlansContent.js`
  (`DOMAIN_BENEFIT`, `DOMAIN_TERMS_TITLE`, `DOMAIN_TERMS` - patru puncte scurte), afișată de `DomainTermsNote.jsx`.

## 7. Ce trebuie schimbat tehnic, mai târziu (neschimbat acum)

- `backend/src/config/subscriptionPlans.js` -> `PRO_PLANNED_BENEFITS.domain` are `quantity: 1`, iar Business
  are comentariul „domeniul rămâne UNUL singur”. Decizia cere **3 domenii la Business**, câte unul pe magazin,
  și regula de reînnoire din §2 (azi: `renewal: "while_subscription_active_and_eligible"`).
  `registrant`, `grantLimit` și `onCancellation` corespund deja deciziei.
  Schimbarea cere un `TERMS_VERSION` nou și rularea seed-ului, deci aprobare separată.
- Termenii abonamentului și acordul cu vânzătorii trebuie să conțină regulile din §2–§4 (și §5, dacă se adoptă)
  înainte de vânzarea Pro sau Business.
- Înregistrarea și reînnoirea domeniilor: integrarea cu registrarul nu există. Termenii WHOIS RoTLD
  interzic automatizarea interogărilor.
- Evidența pe domeniu (necesită migrație, neplanificată încă): magazin, furnizor, data acordării, scadența,
  cine plătește reînnoirea, rezultatul verificării de continuitate la scadență.
- Verificarea continuității la scadență: calcul din istoricul abonamentului (perioade achitate, grație recuperată),
  rulat înainte de scadență, cu notificarea furnizorului când reînnoirea nu mai e inclusă.
- Suspendarea magazinelor independente la expirarea perioadei achitate și alegerea magazinului păstrat la
  Business -> Pro, cu păstrarea designului, configurației și datelor (Store Builder, în lucru în altă sesiune).
