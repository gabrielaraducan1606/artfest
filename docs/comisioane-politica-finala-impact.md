# Politica de comision 2027-03-final: impactul asupra reducerilor Artfest și recompenselor

Data: 2026-12-21. Stare: activă DOAR pe DEV (din 2026-12-21T03:26:14Z), producție neschimbată.
Document de analiză: nu modifică promoțiile, recompensele, Artfest Creators sau promovările existente.

## Politica
- Basic: 5% comision la comenzile din Artfest Marketplace; 0% la comenzile introduse manual; fără domeniu propriu.
- Pro și Business: 0% comision Artfest din vânzări (marketplace, domeniu propriu, comenzi manuale).
- Transportul, procesarea plăților și serviciile de promovare rămân separate de comision.
- Procentul se fixează la plasare (ShipmentCommissionSnapshot); comenzile anterioare nu se recalculează.

## 1. Reduceri suportate de Artfest (platformFundingBps > 0)
- Regula existentă („full”): o reducere finanțată de Artfest NU micșorează suma furnizorului; Artfest o acoperă.
- Basic (5%): reducerea se acoperă din comisionul Artfest; peste valoarea comisionului, diferența e cost net Artfest.
- Pro / Business (0%): nu există comision din care să se acopere. Întreaga reducere devine cost net Artfest.
- La plata cu cardul diferența se reglează din transferul Stripe Connect (Artfest plătește furnizorului mai mult decât a încasat de la client pe acea linie).
- La ramburs (COD), banii sunt încasați prin curier; partea Artfest devine o sumă datorată furnizorului (sold negativ al Artfest față de furnizor), decontată pe fluxul existent.
- DEV azi: 3 coduri active cu finanțare Artfest (2 de tip VENDOR/PLATFORM, 1 INFLUENCER/PLATFORM); 0 campanii vendor active cu finanțare Artfest.

## 2. Recompense pentru recomandări și influenceri
- Recompensele de recomandare între vânzători (VendorReferralEarningEntry) și câștigurile influencerilor (InfluencerCommissionAgreement.commissionBps) sunt un procent DIN comisionul Artfest al comenzii.
- Pro / Business: comision 0 => recompensa calculată pentru vânzările lor devine 0, chiar dacă atribuirea e validă.
- Basic: recompensa se calculează din 5% (de ex. 20% din comision = 1% din valoarea produselor).
- „Beneficiul own-sale” afișat în Recomandări (diferența standard - redus) devine 0 sub politica pe canal: codurile și linkurile proprii nu mai schimbă comisionul.
- DEV azi: 2 acorduri de influencer acceptate. Promovările active rămân neschimbate; doar suma calculată pe comenzile NOI ale furnizorilor Pro/Business ajunge 0.

## 3. Riscuri de comunicare
- Influencerii și vânzătorii care recomandă pot vedea câștiguri 0 la comenzi atribuite corect (furnizor Pro/Business), fără explicație în interfață.
- Ofertele cu finanțare Artfest pentru produse Pro/Business devin integral cost de marketing.
- Termenii pentru furnizori și influenceri trebuie actualizați înainte de producție (notificare P2B de 15 zile).

## Decizii deschise (analiză separată)
- Mecanismul de finanțare a reducerilor Artfest pentru Pro/Business (buget, plafon, excludere).
- Baza recompenselor de recomandare / influencer când comisionul e 0 (sumă fixă, procent din vânzare, buget separat).
- Nu se introduc comisioane suplimentare pentru compensarea acestor costuri (decizie 2026-12-21).
