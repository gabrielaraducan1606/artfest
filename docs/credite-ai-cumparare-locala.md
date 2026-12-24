# Credite AI – verificarea locală a cumpărării (Stripe TEST)

Stare la 2026-12-22: circuitul e complet în cod, **oprit implicit**, imposibil pe serverele publicate
(Render / Vercel / NODE_ENV=production). Nicio plată, factură reală sau trimitere ANAF fără aprobare.

## De ce modalul era gol
1. Tabelul `AiCreditPack` pe DEV nu are niciun pachet (pachetele se creează în Admin, inactive implicit).
2. `AI_CREDIT_PURCHASE_ENABLED` și `AI_CREDIT_INVOICING_MODE` nu sunt setate în `backend/.env`.
3. Dialogul afișa două mesaje „în curând” separate; acum afișează un singur mesaj, după motivul real.

## Variabile (doar `backend/.env` local)
| Variabilă | Valoare | Rol |
|---|---|---|
| `NODE_ENV` | `development` | obligatoriu (verificarea Stripe TEST local) |
| `APP_URL` | `http://localhost:5173` | revenirea din Stripe; trebuie să fie localhost |
| `STRIPE_SECRET_KEY` | `sk_test_…` (existentă) | doar cheie TEST |
| `STRIPE_WEBHOOK_SECRET` | existent, sau `npm run stripe:listen` | `stripe:listen` scrie secretul în `backend/.env.stripe-cli` |
| `AI_CREDIT_WALLET_UI` | `on` (opțional local) | panoul de credite |
| `AI_CREDIT_PURCHASE_ENABLED` | `true` | comutatorul cumpărării |
| `AI_CREDIT_INVOICING_MODE` | `simulate` | document LOCAL, fără SmartBill (live e blocat în cod) |
| `AI_CREDIT_DEBIT` | `on` (doar pentru verificarea consumului) | debitarea creditelor |

Pornire: backend + frontend local, apoi `cd backend && npm run stripe:listen` (Stripe CLI autentificat pe contul TEST).
Evenimentele procesate: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`.

Motivele pentru care cumpărarea rămâne oprită apar în Admin → Consum AI → Achiziții de credite.

## Pachete
Nu există prețuri aprobate. Se creează în Admin → Consum AI → Pachete (denumire, credite, preț, activ).
Fără niciun pachet activ, furnizorul vede „Nu există încă pachete de credite disponibile”.

## Ce se verifică (după aprobarea unei plăți TEST)
- carduri selectabile, rezumat, total; „Continuă la plată” activ doar cu pachet ales și cumpărare disponibilă;
- plată reușită (card `4242 4242 4242 4242`): creditele apar o singură dată, după webhook; revenire în Asistent;
- plată eșuată (`4000 0000 0000 0002`) / abandonată (închidere Checkout): fără credite, stare „Eșuată” / „Abandonată”;
- reluarea aceluiași eveniment webhook: nicio dublare;
- factura simulată: Admin → Facturare → „Credite AI”, legată de achiziție și de PaymentIntent;
- rambursare din panoul Stripe TEST: se scade doar partea neconsumată (Admin → „Cât se poate rambursa”), storno simulat.

## Rezultatul verificării Stripe TEST (2026-12-22, local/DEV)
Furnizor de test „TEST abonament pro-lunar”, pachet dedicat „[TEST local] Verificare circuit” (50 credite, 29 lei, dezactivat după test).
- Cont Stripe principal Artfest (Sandbox); PaymentIntent fără transfer_data / on_behalf_of / application_fee / destinație.
- Plată reușită (4242): creditată o singură dată (20 -> 70); webhook repetat și eveniment nou pe aceeași sesiune = fără dublare.
- Comision Stripe real notat: 1,91 lei. Factură simulată SIMULARE, PDF descărcabil de furnizor.
- Card refuzat (4000…0002): fără credite; sesiune închisă -> EXPIRED. Abandon -> EXPIRED. async_payment_failed (simulat, semnat) -> FAILED.
- Rambursări: 50% -> 25 credite scoase; după consumul a 30 credite, restul de 14,50 lei a scos doar 15 credite (10 deja folosite, semnalate). Storno: cereri legate de factura inițială, neemise automat.

## Activarea ulterioară în producție (pregătită, NEACTIVATĂ)
Backend (Render), fiecare aprobare cu valoarea exactă `approved`:
- `AI_CREDIT_WALLET_UI=on`
- `AI_CREDIT_DEBIT=on` + `AI_CREDIT_PRODUCTION_DEBIT=approved`
- `AI_CREDIT_PURCHASE_ENABLED=true` + `AI_CREDIT_PRODUCTION_PURCHASE=approved`
- `AI_CREDIT_INVOICING_MODE=live` + `AI_CREDIT_INVOICE_SERIES`, `AI_CREDIT_INVOICE_TAX_NAME`, `AI_CREDIT_INVOICE_TAX_PERCENT`, `AI_CREDIT_INVOICE_PAYMENT_TYPE` + `AI_CREDIT_LIVE_INVOICING=approved`
- `STRIPE_SECRET_KEY=sk_live_…`, `STRIPE_WEBHOOK_SECRET` (endpoint live cu cele 5 evenimente), variabilele SmartBill existente
Fără oricare dintre ele, Admin → Consum AI → Achiziții afișează motivul exact. Vercel: nicio variabilă nouă.
