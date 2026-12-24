# Migrații Prisma pe Neon: folosește conexiunea directă

Pe scurt: comenzile `prisma migrate` (`deploy`, `status`, `resolve`, `dev`) trebuie rulate pe **hostul direct** al
bazei Neon, nu pe hostul cu `-pooler` (pgbouncer). Aplicația poate rămâne pe pooler.

## De ce

- `prisma migrate` ia o blocare advisory de sesiune (`pg_advisory_lock(72707369)`) ca două migrări să nu ruleze
  simultan și o eliberează la final, pe aceeași conexiune.
- Prin pgbouncer (modul tranzacție) comenzile aceleiași rulări pot ajunge pe conexiuni diferite din pool; eliberarea
  nu ajunge pe conexiunea care a luat blocarea, iar blocarea rămâne „orfană” până când pooler-ul închide conexiunea.
- Efect: următorul `prisma migrate` așteaptă blocarea și se oprește cu **P1002** (timeout la `pg_advisory_lock`).
  Datele nu sunt afectate; e doar o blocare de coordonare.
- Cazuri pe DEV: 2026-10-14 (P1002 la `migrate dev`) și 2026-12-10 (blocare rămasă după aplicarea migrației
  `20261212120000_ai_credit_bonus_packs`, pid 839; la verificarea din 2026-12-11 dispăruse singură).

## Cum se obține hostul direct

În consola Neon, la „Connection details”, debifează „Connection pooling”. Diferența e doar în host:

```
pooler:  ep-<nume>-pooler.<regiune>.aws.neon.tech
direct:  ep-<nume>.<regiune>.aws.neon.tech
```

Utilizatorul, parola, baza și parametrii (`sslmode=require`) rămân aceiași.

`prisma/schema.prisma` are deja `directUrl = env("DIRECT_URL")`: Prisma Migrate folosește `DIRECT_URL`, aplicația
folosește `DATABASE_URL`. Recomandarea: în `backend/.env` (DEV) și în variabilele serverului (producție),
`DIRECT_URL` = hostul direct, `DATABASE_URL` = pooler. Azi (2026-12-11) ambele sunt pe pooler în `.env` local.

## Rulare fără a modifica `.env`

Suprascrie `DIRECT_URL` doar pentru procesul comenzii (nu rămâne salvat nicăieri):

PowerShell:

```powershell
cd backend
$env:DIRECT_URL = "<URL-ul direct, fără -pooler>"
npx prisma migrate status
npx prisma migrate deploy
Remove-Item Env:DIRECT_URL
```

Git Bash:

```bash
cd backend
DIRECT_URL="<URL-ul direct, fără -pooler>" npx prisma migrate status
DIRECT_URL="<URL-ul direct, fără -pooler>" npx prisma migrate deploy
```

Nu lipi URL-ul cu parolă în tichete, chat sau loguri; dacă a apărut undeva, rotește parola în Neon.

## Ordinea recomandată

1. `npx prisma migrate status` (pe hostul direct): ce e aplicat, ce lipsește, nimic eșuat.
2. Verifică blocarea (doar citire, poate rula pe oricare host - `pg_locks` e global):

   ```sql
   SELECT l.pid, l.granted, a.state, a.backend_start, a.application_name
   FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid
   WHERE l.locktype = 'advisory' AND l.objid = 72707369;
   ```

   Niciun rând = liber.
3. Producție: întâi un branch Neon de backup; migrațiile într-o fereastră cu trafic mic.
4. `npx prisma migrate deploy` pe hostul direct.
5. Verificare fără diferențe între bază și schemă:

   ```bash
   npx prisma migrate diff --from-url "<URL direct>" --to-schema-datamodel prisma/schema.prisma --script
   ```

   Rezultatul trebuie să fie o migrație goală.

## Dacă blocarea a rămas

- Nu rula `prisma migrate` din nou în buclă și nu șterge rânduri din `_prisma_migrations`.
- Varianta sigură: așteaptă - pooler-ul închide conexiunile inactive, iar blocarea dispare (așa s-a întâmplat pe
  2026-12-10/11).
- Varianta manuală, **doar de către un om, după verificare**: confirmă cu interogarea de mai sus că pid-ul e
  inactiv (`state = 'idle'`) și că nicio migrare nu rulează, apoi, pe hostul direct:

  ```sql
  SELECT pg_terminate_backend(<pid>);
  ```

  Scripturile și asistenții de cod nu închid conexiuni și nu elimină blocări automat.

## Legături

- Migrațiile creditelor AI: `docs/credite-ai-analiza.md` §11.3, §14.3, §15.1.
