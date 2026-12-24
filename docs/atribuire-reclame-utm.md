# Parametrii reclamelor Artfest

Artfest recunoaște o sosire din publicitatea proprie după adresa primei pagini. Regula ține 24 de ore și
funcționează doar când atribuirea clienților proprii este pornită. Nu schimba campaniile active înainte de atunci.

Contează ca reclamă Artfest o adresă **fără `?ref=`** care are:
- un identificator de click: `gclid`, `gbraid`, `wbraid` (Google), `ttclid` (TikTok), `msclkid` (Microsoft); sau
- `utm_medium` cu una dintre valorile `cpc`, `ppc`, `paid`, `paid_search`, `paid_social`, `display`
  (și fără separator sau cu `-`; majusculele nu contează).

`fbclid` nu este folosit, deoarece Facebook îl adaugă și la linkuri din postări obișnuite. **Pentru Facebook și
Instagram, `utm_medium=paid_social` este obligatoriu.**

| Platformă | Parametri recomandați | Recunoaștere |
| --- | --- | --- |
| Google Ads | `utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_content={creative}&utm_term={keyword}` | automat prin `gclid` dacă etichetarea automată este pornită; altfel prin `utm_medium` |
| Facebook | `utm_source=facebook&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_content={{ad.name}}` | doar prin `utm_medium` |
| Instagram | `utm_source=instagram&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_content={{ad.name}}` | doar prin `utm_medium` |
| TikTok | `utm_source=tiktok&utm_medium=paid_social&utm_campaign=__CAMPAIGN_NAME__&utm_content=__CID_NAME__` | prin `ttclid` sau `utm_medium`; și valoarea automată `Paid` este recunoscută |

- O reclamă Meta care rulează și pe Facebook, și pe Instagram poate folosi `utm_source=meta`; recunoașterea nu depinde
  de sursă.
- Parametrii dinamici Meta nu au putut fi confirmați în documentația oficială, care nu se deschide automat. Verifică-i
  cu previzualizarea din Ads Manager. Recunoașterea depinde doar de valoarea fixă `utm_medium`.
- Nu pune `?ref=` în reclamele Artfest. Vânzătorii care își plătesc propriile reclame trebuie să pună `?ref=codul-lor`.

## Pot fi manipulați parametrii?

Da, orice parametru din adresă poate fi scris de oricine. Ce se poate obține:

| Încercare | Efect |
| --- | --- |
| Parametri de reclamă falși | Cel mult amână cu 24 de ore o atribuire nouă. Nu anulează una existentă. |
| Ștergerea parametrilor înainte de click pe linkul magazinului | Comanda poate deveni proprie. Este nevoie de colaborarea cumpărătorului și nu poate fi exclusă tehnic. |
| Cod `ref` inventat sau al altui magazin | Ignorat, respectiv valabil doar pentru produsele acelui magazin. |
| Procent, plan, vânzător sau durată trimise din browser | Ignorate; le stabilește serverul. |
| Moment fals al vizitei | Limitat de server: nu în viitor și cel mult 7 zile în urmă. |
| Modificarea cookie-ului | Respins; este semnat. |
| Artfest încărcat ascuns într-o altă pagină | Nu creează atribuire. |

Surse: [TikTok – parametri UTM](https://ads.tiktok.com/help/article/track-offsite-web-events-with-utm-parameters),
[TikTok – parametri URL](https://ads.tiktok.com/help/article/how-to-add-url-parameters-to-your-website-url-in-tiktok-ads-manager),
[TikTok Click ID](https://ads.tiktok.com/help/article/tiktok-click-id),
[Google – ValueTrack](https://support.google.com/google-ads/answer/6305348),
[Google – etichetare automată](https://support.google.com/google-ads/answer/3095550).
