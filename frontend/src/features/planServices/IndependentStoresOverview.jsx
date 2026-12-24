// src/features/planServices/IndependentStoresOverview.jsx
//
// Setări -> Marketplace și magazine: administrarea PERMANENTĂ a magazinelor independente și a domeniilor.
// O fișă pe magazin (Business: fiecare magazin separat): marketplace, site, domeniu, conectare, publicare,
// butoanele Conectează / Administrează domeniul, Personalizează, Previzualizează, site-ul public.
// Reutilizează integral fluxurile existente: solicitarea domeniului inclus și discuția (IndependentStoreDomainCard),
// „Am deja un domeniu” (ExistingDomainForm), starea, instrucțiunile DNS și verificarea (VendorDomainStatus).
// Basic: beneficiile magazinului propriu + upgrade, fără operațiuni de domeniu.

import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";
import { storeBuilderUrl, storeSitePreviewUrl, VENDOR_SUBSCRIPTION_URL } from "../../config/vendorNavigation.js";
import { STORE_BUILDER_API } from "../storeBuilder/storeBuilderLogic.js";
import { SALES_CHANNELS_API } from "../../pages/Vendor/Settings/salesChannels/salesChannelsView.js";
import { storeRows } from "./storesOverviewView.js";
import IndependentStoreDomainCard from "./IndependentStoreDomainCard.jsx";
import ExistingDomainForm from "./ExistingDomainForm.jsx";
import VendorDomainStatus from "./VendorDomainStatus.jsx";
import styles from "./PlanServices.module.css";

const PLAN_SERVICES_API = "/api/vendors/me/plan-services";

// doar afișare: tonul stării (conectat / publicat = ok, în așteptare, suspendat, neconfigurat)
function toneOf(tone, configured) {
  if (tone === "on") return "ok";
  if (tone === "off") return "warn";
  return configured ? "pending" : "none";
}

function StateBadge({ tone, children }) {
  return (
    <span className={styles.badge} data-tone={tone}>
      <span className={styles.dot} data-tone={tone} aria-hidden="true" />
      {children}
    </span>
  );
}

export default function IndependentStoresOverview() {
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [cardKey, setCardKey] = useState(0);
  const selected = params.get("magazin");

  const load = useCallback(async () => {
    setError("");
    // fiecare sursă e independentă: una indisponibilă nu ascunde celelalte informații
    const [planServices, channels, builder] = await Promise.all([
      api(PLAN_SERVICES_API).catch(() => null),
      api(SALES_CHANNELS_API).catch(() => null),
      api(STORE_BUILDER_API).catch(() => null),
    ]);
    if (!planServices && !channels && !builder) setError("Nu am putut încărca magazinele. Încearcă din nou.");
    setData({ planServices, channels, builder });
    setCardKey((k) => k + 1);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const rows = useMemo(() => (data ? storeRows(data) : []), [data]);
  const paid = Boolean(data?.planServices?.plan?.isPaidPlan);

  // linkul „Conectează domeniul” (Store Builder / altă pagină) deschide direct panoul domeniului
  useEffect(() => {
    if (data && window.location.hash === "#domeniu") document.getElementById("domeniu")?.scrollIntoView({ block: "start" });
  }, [data, selected]);

  const openDomain = (id) => {
    const next = new URLSearchParams(params);
    next.set("tab", "channels");
    next.set("magazin", id);
    setParams(next, { replace: true });
    requestAnimationFrame(() => document.getElementById("domeniu")?.scrollIntoView({ block: "start", behavior: "smooth" }));
  };

  if (!data && !error) return <p className={styles.muted}>Se încarcă magazinele…</p>;

  const selectedRow = rows.find((r) => r.id === selected) || null;
  const domainsOfSelected = selectedRow ? (data?.planServices?.domains || []).filter((d) => String(d.store?.id || "") === selectedRow.id) : [];
  const existingStores = data?.planServices?.existingDomainStores || [];
  // domeniile simulate (DEV): marcate vizibil ca domenii de test
  const simulatedIds = new Set((data?.planServices?.domains || []).filter((d) => d.simulated).map((d) => String(d.store?.id || "")));

  return (
    <section className={styles.card} aria-labelledby="own-stores-title" data-testid="independent-stores-overview">
      <div className={styles.head}>
        <div>
          <p className={styles.eyebrow}>{data?.planServices?.plan?.name ? `Abonament ${data.planServices.plan.name}` : "Magazine"}</p>
          <h2 id="own-stores-title" className={styles.title}>Magazinele tale și domeniile proprii</h2>
          <p className={styles.muted}>
            Pentru fiecare magazin: participarea în Artfest Marketplace, site-ul independent și domeniul propriu.
          </p>
        </div>
        {!paid && (
          <Link className={styles.secondary} to={VENDOR_SUBSCRIPTION_URL}>
            Vezi abonamentele
          </Link>
        )}
      </div>

      {error && <p className={styles.error} role="alert">{error}</p>}

      {!paid && data?.planServices && (
        <div className={styles.notice} data-testid="own-store-upgrade">
          <p>
            <strong>Magazin propriu pe domeniul tău, cu Pro sau Business.</strong> Poți personaliza și previzualiza site-ul
            gratuit; publicarea pe domeniu propriu și conectarea domeniului sunt incluse în abonamentele Pro (un magazin) și
            Business (până la trei magazine), conform condițiilor planului.
          </p>
          <Link className={styles.primary} to={VENDOR_SUBSCRIPTION_URL}>
            Treci la Pro sau Business
          </Link>
        </div>
      )}

      {!rows.length && !error ? <p className={styles.muted}>Nu ai încă un magazin de produse.</p> : null}

      <ul className={styles.storeList}>
        {rows.map((r) => (
          <li key={r.id} className={styles.box} data-testid="own-store-row" aria-current={r.id === selected ? "true" : undefined}>
            <h3 className={styles.storeTitle}>{r.name}</h3>
            <div className={styles.channelGrid}>
              <section className={styles.channel} aria-label={`Artfest Marketplace: ${r.name}`}>
                <p className={styles.channelTitle}>Artfest Marketplace</p>
                <StateBadge tone={r.marketplace.tone === "on" ? "ok" : r.channel?.marketplaceStatus === "PENDING_REVIEW" ? "pending" : "none"}>{r.marketplace.label}</StateBadge>
              </section>
              <section className={`${styles.channel} ${styles.channelOwn}`} aria-label={`Magazin propriu: ${r.name}`}>
                <p className={styles.channelTitle}>Magazin propriu</p>
                <dl className={styles.facts}>
                  <dt>Site</dt>
                  <dd>{r.ownStore}</dd>
                  <dt>Domeniu</dt>
                  <dd>
                    {r.domain.hostname || "—"}
                    {simulatedIds.has(r.id) && <span className={styles.testTag}>Domeniu de test</span>}
                  </dd>
                  <dt>Conectare</dt>
                  <dd>
                    <StateBadge tone={toneOf(r.domain.tone, Boolean(r.domain.hostname))}>{r.domain.connection}</StateBadge>
                  </dd>
                  <dt>Publicare</dt>
                  <dd>
                    <StateBadge tone={toneOf(r.publication.tone, Boolean(r.site))}>{r.publication.label}</StateBadge>
                  </dd>
                </dl>
              </section>
            </div>
            <div className={styles.actions}>
              {r.actions.domain === "connect" && (
                <button type="button" className={styles.primary} onClick={() => openDomain(r.id)}>
                  Conectează domeniul
                </button>
              )}
              {r.actions.domain === "manage" && (
                <button type="button" className={styles.primary} onClick={() => openDomain(r.id)}>
                  Administrează domeniul
                </button>
              )}
              {r.actions.customize && (
                <Link className={styles.secondary} to={storeBuilderUrl(r.id)}>
                  Personalizează site-ul
                </Link>
              )}
              {r.actions.preview && (
                <a className={styles.secondary} href={storeSitePreviewUrl(r.id)} target="_blank" rel="noopener noreferrer">
                  Previzualizează
                </a>
              )}
              {r.actions.publicUrl && (
                <a className={styles.secondary} href={r.actions.publicUrl} target="_blank" rel="noopener noreferrer">
                  Deschide site-ul public
                </a>
              )}
            </div>
          </li>
        ))}
      </ul>

      {paid && selectedRow && (
        <div id="domeniu" className={styles.box} data-testid="store-domain-panel">
          <h3 className={styles.boxTitle}>
            Domeniul magazinului „{selectedRow.name}”
            {simulatedIds.has(selectedRow.id) && <span className={styles.testTag}>Domeniu de test</span>}
          </h3>
          {domainsOfSelected.length ? (
            <VendorDomainStatus domains={domainsOfSelected} onChanged={load} />
          ) : (
            <>
              <p className={styles.muted}>
                Două variante: domeniul .ro inclus în abonament (îl configurăm împreună, după o scurtă discuție) sau un domeniu pe
                care îl deții deja. Nimic nu se modifică automat în DNS.
              </p>
              <ExistingDomainForm key={`${selectedRow.id}-${cardKey}`} stores={existingStores} initialServiceId={selectedRow.id} onDone={load} />
            </>
          )}
        </div>
      )}

      {/* fluxul existent complet: domeniul inclus, discuția telefonică, toate domeniile, beneficiile planului */}
      {paid && <IndependentStoreDomainCard key={cardKey} />}
    </section>
  );
}
