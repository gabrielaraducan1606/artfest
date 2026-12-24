// src/features/creators/vendor/CreatorCatalogProfilePage.jsx
//
// Artfest Creators 1b - pagina unui influencer, așa cum o vede vânzătorul
// (/vendor/influenceri/:slug). Conținutul = versiunea aprobată de Artfest.
// Ofertele: doar versiunea aprobată de Artfest a ofertelor active (etapa 1c).
// Etapa 2a: „Propune o colaborare” (doar în schimbul produselor); fără plăți.

import { useEffect, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { ChevronLeft, ExternalLink, Info, MapPin, UserRound } from "lucide-react";

import { api } from "../../../lib/api";
import { formatFollowers, friendlyError } from "../creatorsLogic.js";
import { CATALOG_API, CATALOG_PATH, priceText } from "./creatorsCatalogLogic.js";
import styles from "./CreatorsCatalog.module.css";
import { COLLAB_PATHS } from "../collabs/collabLogic.js";

const cx = (...xs) => xs.filter(Boolean).join(" ");
const LANGUAGE_LABELS = { ro: "Română", en: "Engleză", hu: "Maghiară" };

export default function CreatorCatalogProfilePage() {
  const { slug } = useParams();
  const location = useLocation();
  const backTo = typeof location.state?.from === "string" && location.state.from.startsWith(CATALOG_PATH) ? location.state.from : CATALOG_PATH;

  const [profile, setProfile] = useState(null);
  const [error, setError] = useState("");
  const [notFound, setNotFound] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    setNotFound(false);
    api(`${CATALOG_API}/${encodeURIComponent(slug || "")}`)
      .then((res) => alive && setProfile(res.profile))
      .catch((e) => {
        if (!alive) return;
        if (e?.status === 404 || e?.data?.error === "creator_not_found") setNotFound(true);
        else setError(friendlyError(e, "Nu am putut încărca profilul. Încearcă din nou."));
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [slug]);

  const back = (
    <Link to={backTo} className={styles.backLink}>
      <ChevronLeft size={16} aria-hidden="true" /> Înapoi la creatori
    </Link>
  );

  if (loading) {
    return (
      <main className={styles.page} aria-busy="true">
        {back}
        <div className={styles.skeleton} style={{ marginTop: 12, height: 160 }} />
        <div className={styles.skeleton} style={{ marginTop: 12 }} />
      </main>
    );
  }

  if (notFound || error || !profile) {
    return (
      <main className={styles.page}>
        {back}
        <div className={notFound ? styles.empty : styles.error} role={notFound ? undefined : "alert"} style={{ marginTop: 12 }}>
          <strong>{notFound ? "Profilul nu există sau nu mai este disponibil." : error}</strong>
          <Link className={styles.btn} to={CATALOG_PATH}>
            Vezi toți creatorii
          </Link>
        </div>
      </main>
    );
  }

  const price = priceText(profile.price);
  const acceptsPaid = profile.collabTypes?.some((t) => t.value === "paid");

  return (
    <main className={styles.page}>
      {back}

      <section className={styles.profileHero} style={{ marginTop: 10 }} aria-labelledby="creator-name">
        {profile.avatarUrl ? (
          <img className={cx(styles.avatar, styles.avatarLg)} src={profile.avatarUrl} alt={`Fotografia de profil: ${profile.displayName}`} width={96} height={96} />
        ) : (
          <span className={cx(styles.avatar, styles.avatarLg, styles.avatarPlaceholder)} aria-hidden="true">
            <UserRound size={36} />
          </span>
        )}
        <div style={{ minWidth: 0, display: "grid", gap: 8 }}>
          <div>
            <h1 id="creator-name" className={styles.profileName}>
              {profile.displayName}
            </h1>
            {profile.city ? (
              <span className={styles.meta}>
                <MapPin size={14} aria-hidden="true" /> {profile.city}
              </span>
            ) : null}
          </div>
          {profile.niches?.length ? (
            <div className={styles.chips} aria-label="Nișe de conținut">
              {profile.niches.map((n) => (
                <span key={n.value} className={styles.chip}>
                  {n.label}
                </span>
              ))}
            </div>
          ) : null}
          {profile.collabTypes?.length ? (
            <div className={styles.chips} aria-label="Colaborări acceptate">
              {profile.collabTypes.map((t) => (
                <span key={t.value} className={cx(styles.chip, styles.chipAccent)}>
                  {t.label}
                </span>
              ))}
            </div>
          ) : null}
          {profile.collabTypes?.some((t) => t.value === "products") ? (
            <Link className={styles.btnPrimary} to={COLLAB_PATHS.propose(profile.slug)} style={{ justifySelf: "start" }} data-propose-top>
              Propune o colaborare
            </Link>
          ) : null}
        </div>
      </section>

      <div className={styles.profileLayout}>
        <div>
          {profile.bio ? (
            <section className={styles.panel} aria-labelledby="creator-about">
              <h2 id="creator-about" className={styles.panelTitle}>
                Despre
              </h2>
              <p className={styles.bio}>{profile.bio}</p>
            </section>
          ) : null}

          {profile.portfolio?.length ? (
            <section className={styles.panel} aria-labelledby="creator-portfolio">
              <h2 id="creator-portfolio" className={styles.panelTitle}>
                Portofoliu
              </h2>
              <div className={styles.portfolioGrid}>
                {profile.portfolio.map((item, i) => (
                  <figure key={`${item.title}-${i}`} className={styles.portfolioItem}>
                    {item.kind === "IMAGE" && item.imageUrl ? (
                      <img className={styles.portfolioImg} src={item.imageUrl} alt={item.title} loading="lazy" />
                    ) : item.linkUrl ? (
                      <a className={styles.portfolioLink} href={item.linkUrl} target="_blank" rel="noopener noreferrer nofollow">
                        <ExternalLink size={18} aria-hidden="true" />
                        Deschide materialul
                      </a>
                    ) : null}
                    <figcaption className={styles.portfolioCaption}>
                      <strong>{item.title}</strong>
                      {item.description ? <span className={styles.meta}>{item.description}</span> : null}
                    </figcaption>
                  </figure>
                ))}
              </div>
            </section>
          ) : null}

          {profile.offers?.length ? (
            <section className={styles.panel} aria-labelledby="creator-offers">
              <h2 id="creator-offers" className={styles.panelTitle}>
                Oferte de promovare
              </h2>
              <div className={styles.offerList}>
                {profile.offers.map((offer) => {
                  const offerPrice = priceText(offer.price);
                  return (
                    <article key={offer.id} className={styles.offerItem} data-catalog-offer>
                      <div className={styles.offerHead}>
                        <h3 className={styles.offerTitle}>{offer.title}</h3>
                        {offer.typeLabel ? <span className={cx(styles.chip, styles.chipAccent)}>{offer.typeLabel}</span> : null}
                      </div>
                      <span className={styles.meta}>
                        {[offer.platformLabel, offer.deliverables.map((d) => `${d.count} × ${d.label}`).join(", "), offer.turnaroundDays ? `termen ${offer.turnaroundDays} ${offer.turnaroundDays === 1 ? "zi" : "zile"}` : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                      {offer.description ? <p className={styles.bio} style={{ fontSize: 14 }}>{offer.description}</p> : null}
                      {offer.conditions ? (
                        <p className={styles.meta} style={{ display: "block", whiteSpace: "pre-wrap" }}>
                          <strong>Condiții:</strong> {offer.conditions}
                        </p>
                      ) : null}
                      {offer.acceptsProduct ? <span className={styles.meta}>Acceptă și produse în schimbul promovării.</span> : null}
                      {offerPrice ? (
                        <div className={styles.price}>
                          <span className={styles.priceLabel}>{offerPrice.label}</span>
                          <span className={styles.priceAmount}>{offerPrice.amount}</span>
                          <span className={styles.priceNote}>{offerPrice.note}</span>
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            </section>
          ) : null}

          {profile.categories?.length ? (
            <section className={styles.panel} aria-labelledby="creator-categories">
              <h2 id="creator-categories" className={styles.panelTitle}>
                Categorii de produse promovate
              </h2>
              <div className={styles.chips}>
                {profile.categories.map((c) => (
                  <span key={c.value} className={styles.chip}>
                    {c.label}
                    {c.kind === "group" ? (c.partial ? " (o parte din grupă)" : " (toată grupa)") : ""}
                  </span>
                ))}
              </div>
            </section>
          ) : null}
        </div>

        <aside>
          <section className={styles.panel} aria-labelledby="creator-socials">
            <h2 id="creator-socials" className={styles.panelTitle}>
              Rețele sociale
            </h2>
            {(profile.socials || []).map((s) => (
              <a key={s.platform} className={styles.socialLink} href={s.url} target="_blank" rel="noopener noreferrer nofollow">
                <span>
                  <strong>{s.label}</strong>
                  <span className={styles.meta}>{s.handle?.startsWith("@") ? s.handle : `@${s.handle}`}</span>
                </span>
                <span style={{ textAlign: "right", fontSize: 13 }}>
                  {s.followersDeclared ? `${formatFollowers(s.followersDeclared)} urmăritori` : "-"}
                  {s.avgViewsDeclared ? (
                    <span className={styles.meta} style={{ display: "block" }}>
                      {formatFollowers(s.avgViewsDeclared)} vizualizări medii
                    </span>
                  ) : null}
                </span>
              </a>
            ))}
            <span className={styles.declared}>Cifrele sunt declarate de creator și nu sunt verificate de Artfest.</span>
          </section>

          <section className={styles.panel} aria-labelledby="creator-collab">
            <h2 id="creator-collab" className={styles.panelTitle}>
              Colaborare
            </h2>
            <dl className={styles.dl}>
              <div>
                <dt>În schimbul produselor</dt>
                <dd>{profile.collabTypes?.some((t) => t.value === "products") ? "Da" : "Nu"}</dd>
              </div>
              <div>
                <dt>Colaborări plătite</dt>
                <dd>{acceptsPaid ? "Da" : "Nu"}</dd>
              </div>
              {profile.typicalTurnaroundDays ? (
                <div>
                  <dt>Termen obișnuit</dt>
                  <dd>{profile.typicalTurnaroundDays === 1 ? "1 zi" : `${profile.typicalTurnaroundDays} zile`}</dd>
                </div>
              ) : null}
              {profile.contentLanguages?.length ? (
                <div>
                  <dt>Limba conținutului</dt>
                  <dd>{profile.contentLanguages.map((l) => LANGUAGE_LABELS[l] || l).join(", ")}</dd>
                </div>
              ) : null}
            </dl>

            {price ? (
              <div className={styles.price}>
                <span className={styles.priceLabel}>{price.label}</span>
                <span className={styles.priceAmount}>{price.amount}</span>
                <span className={styles.priceNote}>{price.note}</span>
              </div>
            ) : acceptsPaid ? (
              <span className={styles.noPrice}>Creatorul nu a declarat un tarif orientativ.</span>
            ) : null}

            {profile.collabTypes?.some((t) => t.value === "products") ? (
              <Link className={styles.btnPrimary} to={COLLAB_PATHS.propose(profile.slug)} data-propose={profile.slug}>
                Propune o colaborare
              </Link>
            ) : null}
            <p className={styles.notice} style={{ margin: 0 }}>
              <Info size={16} aria-hidden="true" style={{ flex: "0 0 auto", marginTop: 1 }} />
              <span>
                {profile.collabTypes?.some((t) => t.value === "products")
                  ? "Deocamdată poți propune doar colaborări în schimbul produselor. Colaborările plătite vor fi disponibile într-o etapă următoare."
                  : "Acest creator acceptă doar colaborări plătite, care vor fi disponibile într-o etapă următoare."}
              </span>
            </p>
          </section>
        </aside>
      </div>
    </main>
  );
}
