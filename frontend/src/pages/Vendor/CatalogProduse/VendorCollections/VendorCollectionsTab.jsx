import { useCallback, useEffect, useRef, useState } from "react";
import { Check, HandCoins, Link2, Sparkles } from "lucide-react";
import { api } from "../../../../lib/api.js";
import { OWN_ATTRIBUTION_ENABLED } from "../../../../config/features.js";
import { ownOrdersRate } from "../../Subscription/commissionTexts.js";
import { useVendorCommissionRates } from "../../Subscription/useSubscriptionBilling.js";
import { uploadFile } from "../../../../lib/uploadFile.js";
import CollectionItemsManager from "./CollectionItemsManager.jsx";
import CollectionProductPicker from "./CollectionProductPicker.jsx";
import {
  MAX_DISCOUNT_PERCENT,
  NEW_COLLECTION_SETTINGS,
  isSwitchingToAuto,
  isSwitchingToManual,
  pendingModeChange,
  settingsFromCollection,
  settingsPayload,
} from "./collectionSettings.js";
import styles from "./VendorCollectionsTab.module.css";

/*
 * „Colecții” - conceptul UNIC pentru vendor (VendorCollection; înlocuiește
 * VendorCampaign în UI):
 *  - titlu, descriere, cover, activ/inactiv, perioadă opțională;
 *  - reducere opțională DOAR pe produsele proprii, finanțată de vendor;
 *  - selecție MANUALĂ (implicit): doar produsele bifate intră în colecție;
 *    „Include automat toate produsele mele” (allOwnProducts) doar la alegere
 *    explicită (vezi collectionSettings.js);
 *  - produse ale altor magazine, adăugate manual din tot marketplace-ul
 *    (remunerație din recomandare pentru comenzile eligibile, fără reducere pe ele);
 *  - link public /colectie-vendor/:slug.
 *
 * Layout: [ lista colecțiilor ] [ editorul colecției ] pe desktop; pe mobil
 * lista sus, editorul dedesubt. Același formular pentru creare și editare:
 * 1. Date generale  2. Perioadă și reducere (accordion)  3. Produse din colecție
 * (CollectionItemsManager: selecție fixă, eliminare în masă, stări clare)
 * 4. Adaugă produse (CollectionProductPicker: magazinul meu / tot Artfest,
 * filtre, bifare multiplă, „toate rezultatele filtrate”).
 * Backend-ul revalidează tot (eligibilitate, owner, perioadă, plafon reducere).
 */

const PAGE_SIZE = 24;

const STATUS_LABELS = {
  LIVE: "Activă",
  SCHEDULED: "Programată",
  EXPIRED: "Expirată",
  INACTIVE: "Inactivă",
};

/*
 * URL-ul public al colecției, sau null dacă pagina publică nu există:
 * GET /api/public/vendor-collections/:slug răspunde 404 pentru
 * isActive=false (status INACTIVE). Programată / expirată se afișează.
 * Calea vine din backend (publicPath = /colectie-vendor/:slug).
 */
function collectionPublicUrl(collection, referralCode = null) {
  if (!collection || collection.status === "INACTIVE") return null;

  const slug = String(collection.slug || "").trim();
  if (!slug) return null;

  const path = collection.publicPath || `/colectie-vendor/${encodeURIComponent(slug)}`;
  const url = `${window.location.origin}${path}`;
  // linkul copiat de vânzător e o sursă proprie: clientul venit prin el rămâne al magazinului
  return referralCode ? `${url}?ref=${encodeURIComponent(referralCode)}` : url;
}

function errorMessage(err, fallback) {
  return err?.data?.message || err?.message || fallback;
}

/* titlu de pas (01 / 02): doar structură vizuală, fără wizard - secțiunile rămân vizibile */
function StepHeading({ number, title, subtitle, id }) {
  return (
    <div className={styles.step}>
      <span className={styles.stepNumber} aria-hidden="true">
        {number}
      </span>
      <div className={styles.stepText}>
        <h3 id={id}>{title}</h3>
        <p>{subtitle}</p>
      </div>
    </div>
  );
}

export default function VendorCollectionsTab() {
  const commissionRates = useVendorCommissionRates();
  const [collections, setCollections] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // null = formular de colecție nouă; altfel colecția editată
  const [selectedId, setSelectedId] = useState(null);
  const [selected, setSelected] = useState(null);
  const [settings, setSettings] = useState({ ...NEW_COLLECTION_SETTINGS });
  // automat -> manual: păstrează produsele incluse acum ca selecții bifate (alegerea vânzătorului)
  // alegerea modului (radio): selectorul de produse trimite aici vânzătorul
  const modeChoiceRef = useRef(null);
  // accordion „Perioadă și reducere”: deschis implicit doar dacă există valori
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploadingCover, setUploadingCover] = useState(false);
  // id-ul colecției al cărei link tocmai a fost copiat (feedback „Link copiat”)
  const [copiedId, setCopiedId] = useState(null);

  // CTA „Adaugă produse”: focus pe căutarea din selector (CollectionProductPicker)
  const [pickerFocusSignal, setPickerFocusSignal] = useState(0);

  const isCreating = !selectedId;
  // mobil: formularul „Colecție nouă” urcă deasupra listei doar când l-ai cerut
  // explicit (sau nu ai încă nicio colecție); altfel colecțiile existente rămân primele
  const [createRequested, setCreateRequested] = useState(false);

  // mobil: lista se scurtează la primele colecții (pe desktop e completă, cu scroll propriu)
  const [showAllCollections, setShowAllCollections] = useState(false);
  const COMPACT_LIST_COUNT = 4;

  const searchSectionRef = useRef(null);
  const editorFormRef = useRef(null);
  const titleInputRef = useRef(null);
  const searchInputRef = useRef(null);

  /*
   * CTA „+ Adaugă produse în colecție” / „Adaugă produse”: duce la selectorul
   * de produse (care își face singur prima căutare) și pune focus pe căutare.
   */
  function openProductSearch() {
    searchSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    window.setTimeout(() => setPickerFocusSignal((n) => n + 1), 250);
  }

  /* ---------- încărcare ---------- */

  const loadCollections = useCallback(async () => {
    const data = await api("/api/vendor/collections");
    setCollections(Array.isArray(data?.collections) ? data.collections : []);
  }, []);

  useEffect(() => {
    let alive = true;

    (async () => {
      try {
        await loadCollections();
      } catch (err) {
        if (alive) setError(errorMessage(err, "Nu am putut încărca colecțiile."));
      } finally {
        if (alive) setLoading(false);
      }
    })();

    return () => {
      alive = false;
    };
  }, [loadCollections]);

  const loadSelected = useCallback(async (id) => {
    if (!id) {
      setSelected(null);
      setSettings({ ...NEW_COLLECTION_SETTINGS });
      setAdvancedOpen(false);
      return;
    }
    const data = await api(`/api/vendor/collections/${encodeURIComponent(id)}`);
    const next = settingsFromCollection(data?.collection);
    setSelected(data?.collection || null);
    setSettings(next);
    setAdvancedOpen(Number(next.discountPercent) > 0 || Boolean(next.startsAt) || Boolean(next.endsAt));
  }, []);

  useEffect(() => {
    loadSelected(selectedId).catch((err) =>
      setError(errorMessage(err, "Nu am putut încărca colecția."))
    );
  }, [selectedId, loadSelected]);

  /*
   * CTA-ul din banner: deschide formularul de creare (aceeași pagină),
   * derulează la el și pune focus pe „Titlu”.
   */
  function goToCreateForm() {
    startNewCollection();
    window.setTimeout(() => {
      editorFormRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      titleInputRef.current?.focus({ preventScroll: true });
    }, 60);
  }

  function startNewCollection() {
    setCreateRequested(true);
    setNotice("");
    setError("");
    setSelectedId(null);
  }

  function openCollection(id) {
    setNotice("");
    setError("");
    setSelectedId(id);

    // mobil (lista e deasupra editorului): coboară direct la editor
    if (window.matchMedia?.("(max-width: 1023px)").matches) {
      window.setTimeout(() => editorFormRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 120);
    }
  }

  /* ---------- creare / salvare (același formular) ---------- */

  async function submitSettings(event) {
    event.preventDefault();
    if (settings.title.trim().length < 2) return;

    setSaving(true);
    setError("");
    setNotice("");

    try {
      if (isCreating) {
        const data = await api("/api/vendor/collections", {
          method: "POST",
          body: settingsPayload(settings),
        });
        await loadCollections();
        if (data?.collection?.id) setSelectedId(data.collection.id);
        setNotice(
          settings.allOwnProducts
            ? "Colecția a fost creată. Produsele tale sunt incluse automat; poți adăuga și produse de la alte magazine."
            : "Colecția a fost creată. Acum bifează produsele care intră în colecție."
        );
      } else {
        const toManual = isSwitchingToManual(selected, settings);
        const toAuto = isSwitchingToAuto(selected, settings);
        const data = await api(`/api/vendor/collections/${encodeURIComponent(selectedId)}`, {
          method: "PATCH",
          body: settingsPayload(settings, { previous: selected }),
        });
        await Promise.all([loadSelected(selectedId), loadCollections()]);
        setNotice(
          toManual
            ? `Colecția e acum pe „Aleg eu produsele”. ${Number(data?.keptOwnProducts || 0)} produse ale tale au rămas bifate - debifează-le pe cele pe care nu le vrei.`
            : toAuto
              ? "Colecția include acum automat toate produsele tale publice, inclusiv cele pe care le vei publica."
              : "Colecția a fost salvată."
        );
      }
    } catch (err) {
      setError(errorMessage(err, isCreating ? "Nu am putut crea colecția." : "Nu am putut salva colecția."));
    } finally {
      setSaving(false);
    }
  }

  async function uploadCover(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    setUploadingCover(true);
    setError("");

    try {
      const url = await uploadFile(file, "/api/upload");
      setSettings((s) => ({ ...s, coverImage: url }));
    } catch (err) {
      setError(errorMessage(err, "Nu am putut încărca imaginea."));
    } finally {
      setUploadingCover(false);
    }
  }

  async function copyPublicLink(collection) {
    if (!collectionPublicUrl(collection)) return; // inactivă / fără slug: fără link mort

    try {
      // generat o singură dată; apelurile următoare întorc codul existent
      const referral = OWN_ATTRIBUTION_ENABLED
        ? await api("/api/vendors/me/referral-code/generate", { method: "POST" })
        : null;
      const url = collectionPublicUrl(collection, referral?.referralCode);
      await navigator.clipboard.writeText(url);
      setCopiedId(collection.id);
      window.setTimeout(
        () => setCopiedId((current) => (current === collection.id ? null : current)),
        1800
      );
    } catch {
      setError("Nu am putut copia linkul.");
    }
  }

  /* ---------- produse: reîncarcă colecția + lista după adăugare / scoatere ---------- */

  /*
   * Selectorul de produse NU schimbă modul colecției (o singură alegere, în
   * formular): la click pe un produs inclus automat, vânzătorul e dus la
   * alegerea „Aleg eu produsele”.
   */
  const focusModeChoice = useCallback(() => {
    const node = modeChoiceRef.current;
    if (!node) return;
    node.scrollIntoView?.({ behavior: "smooth", block: "center" });
    window.setTimeout(() => node.querySelector("input[type=radio]")?.focus({ preventScroll: true }), 250);
  }, []);

  /*
   * După adăugarea / scoaterea de produse se reîncarcă DOAR datele colecției
   * (itemi, contor), nu și formularul: editările nesalvate (titlu, mod de
   * selecție etc.) nu se pierd.
   */
  const reloadAfterProductsChange = useCallback(async () => {
    if (!selectedId) return;
    const [data] = await Promise.all([
      api(`/api/vendor/collections/${encodeURIComponent(selectedId)}`),
      loadCollections(),
    ]);
    setSelected(data?.collection || null);
  }, [loadCollections, selectedId]);

  /* ---------- render ---------- */

  if (loading) {
    return <div className={styles.state}>Se încarcă colecțiile…</div>;
  }

  const items = Array.isArray(selected?.items) ? selected.items : [];

  /*
   * Modul de selecție a produselor proprii - alegere EXPLICITĂ, vizibilă:
   *  - „Aleg eu produsele” (implicit): doar produsele bifate intră în colecție;
   *  - „Toate produsele mele, automat” (allOwnProducts), inclusiv cele viitoare.
   * Aceeași stare din formular (settings.allOwnProducts) și aceeași salvare
   * (submit pe collection-settings-form) - nu e o a doua setare.
   */
  function selectionModeOption() {
    const pending = isCreating ? null : pendingModeChange(selected, settings);
    const setMode = (auto) => setSettings((s) => ({ ...s, allOwnProducts: auto }));

    return (
      <fieldset className={styles.selectionMode} ref={modeChoiceRef} id="collection-selection-mode">
        <legend className={styles.selectionModeLegend}>Cum intră produsele tale în colecție</legend>

        <label className={styles.check}>
          <input
            type="radio"
            name="collection-selection-mode"
            checked={!settings.allOwnProducts}
            onChange={() => setMode(false)}
          />
          <span>
            <strong>Aleg eu produsele</strong>
            <span className={styles.hint}>
              Intră doar produsele pe care le bifezi. Produsele publicate ulterior nu se adaugă singure.
            </span>
          </span>
        </label>

        <label className={styles.check}>
          <input
            type="radio"
            name="collection-selection-mode"
            checked={settings.allOwnProducts}
            onChange={() => setMode(true)}
          />
          <span>
            <strong>Include automat toate produsele mele</strong>
            <span className={styles.hint}>
              Toate produsele tale publice eligibile intră singure, inclusiv cele pe care le publici de acum înainte.
            </span>
          </span>
        </label>

        <p className={styles.hint}>Produsele altor creatori le alegi manual și rămân în colecție în ambele variante.</p>

        {/* schimbarea modului se aplică DOAR la salvare - un singur pas, explicat clar */}
        {pending ? (
          <div className={styles.modePending} role="status">
            <strong>{pending.title}</strong>
            <span>{pending.text}</span>
            <div className={styles.modePendingActions}>
              <button
                type="submit"
                form="collection-settings-form"
                className={styles.primary}
                disabled={saving || settings.title.trim().length < 2}
              >
                {saving ? "Se salvează…" : pending.saveLabel}
              </button>
              <button
                type="button"
                className={styles.secondary}
                disabled={saving}
                onClick={() => setMode(Boolean(selected?.allOwnProducts))}
              >
                Renunță
              </button>
            </div>
          </div>
        ) : null}
      </fieldset>
    );
  }
  const allOwnActive = Boolean(selected?.allOwnProducts);

  return (
    <div className={styles.wrap}>
      <header className={styles.header}>
        <h2>Colecții</h2>
        <p>
          O colecție e o selecție de produse - ale tale și ale altor magazine Artfest - cu un
          link public. {OWN_ATTRIBUTION_ENABLED
            ? "Clienții veniți prin linkul copiat de aici rămân clienții tăi: plătești comisionul pentru comenzi proprii al planului tău. Poți oferi și"
            : `Pentru produsele tale, comisionul Artfest este ${ownOrdersRate(commissionRates)} și poți oferi`}{" "}
          o reducere; pentru produsele altor magazine poți primi remunerație din recomandare,
          în funcție de comenzile eligibile.
          Vânzătorul rămâne mereu magazinul produsului.
        </p>
      </header>

      {/* ---------- Banner: beneficiu (înaintea formularului de creare) ---------- */}
      <aside className={styles.earnBanner} aria-labelledby="earn-banner-title">
        <span className={styles.earnIcon} aria-hidden="true">
          <Sparkles size={20} strokeWidth={1.75} />
        </span>
        <div className={styles.earnText}>
          <strong id="earn-banner-title">Poți câștiga și din recomandări</strong>
          <p>
            Creează colecții cu produsele tale și cu produse de la alți creatori Artfest. Dacă o
            comandă eligibilă pornește din colecția ta, poți primi remunerație de recomandare.
          </p>
          <p className={styles.earnSecondary}>
            Produsele tale pot beneficia de comision redus, iar produsele altor creatori îți pot
            aduce remunerație din recomandări eligibile.
          </p>
        </div>
        <button type="button" className={`${styles.primary} ${styles.earnCta}`} onClick={goToCreateForm}>
          Creează o colecție
        </button>
      </aside>

      {/* pe mobil, în modul „colecție nouă”, formularul urcă deasupra listei (vezi CSS) */}
      <div
        className={styles.layout}
        data-mode={isCreating && (createRequested || !collections.length) ? "create" : "edit"}
      >
        {/* =============== Lista colecțiilor (sidebar) =============== */}
        <aside className={styles.sidebar} aria-label="Colecțiile tale">
          <div className={styles.sidebarHeader}>
            <h3>Colecțiile tale</h3>
            <button
              type="button"
              className={isCreating ? styles.primary : styles.secondary}
              onClick={startNewCollection}
              aria-pressed={isCreating}
            >
              + Colecție nouă
            </button>
          </div>

          {collections.length ? (
            <>
            <ul className={styles.list}>
              {collections.map((c, index) => {
                const publicUrl = collectionPublicUrl(c);
                const isCopied = copiedId === c.id;

                return (
                <li
                  key={c.id}
                  className={[
                    c.id === selectedId ? styles.listItemActive : styles.listItem,
                    styles.listItemWithCopy,
                    // ascuns doar pe mobil, cât lista e scurtată (colecția deschisă rămâne vizibilă)
                    !showAllCollections && index >= COMPACT_LIST_COUNT && c.id !== selectedId ? styles.listItemExtra : "",
                  ].join(" ")}
                >
                  <button
                    type="button"
                    className={styles.linkButton}
                    onClick={() => openCollection(c.id)}
                    aria-current={c.id === selectedId ? "true" : undefined}
                  >
                    <strong>{c.title}</strong>
                    <span className={styles.listMeta}>
                      {c.allOwnProducts ? "toate produsele tale" : `${c.productsCount} produse`}
                      {c.allOwnProducts && c.productsCount ? ` + ${c.productsCount} selectate` : ""}
                      {c.discountPercent ? ` · -${c.discountPercent}%` : ""}
                    </span>
                    <span className={styles.status} data-status={c.status}>
                      {STATUS_LABELS[c.status] || c.status}
                    </span>
                  </button>

                  {/* linkul public al colecției; dezactivat dacă pagina publică nu există (inactivă) */}
                  <button
                    type="button"
                    className={isCopied ? styles.copyLinkButtonDone : styles.copyLinkButton}
                    onClick={() => copyPublicLink(c)}
                    disabled={!publicUrl}
                    aria-label={
                      publicUrl
                        ? `Copiază linkul public al colecției „${c.title}”`
                        : `Colecția „${c.title}” e inactivă: nu are link public`
                    }
                    title={publicUrl ? "Copiază linkul" : "Colecția e inactivă: pagina publică nu e disponibilă."}
                  >
                    {isCopied ? <Check size={16} aria-hidden="true" /> : <Link2 size={16} aria-hidden="true" />}
                    {isCopied ? <span>Link copiat</span> : null}
                  </button>
                </li>
                );
              })}
            </ul>

            {/* anunț pentru cititoarele de ecran */}
            <span className={styles.srOnly} role="status" aria-live="polite">
              {copiedId ? "Link copiat" : ""}
            </span>
            </>
          ) : (
            <p className={styles.muted}>Nu ai încă nicio colecție.</p>
          )}

          {collections.length > COMPACT_LIST_COUNT ? (
            <button
              type="button"
              className={styles.listToggle}
              aria-expanded={showAllCollections}
              onClick={() => setShowAllCollections((v) => !v)}
            >
              {showAllCollections ? "Arată mai puține" : `Vezi toate colecțiile (${collections.length})`}
            </button>
          ) : null}
        </aside>

        {/* =============== Editorul colecției =============== */}
        <section className={styles.editor} aria-label="Editor colecție">
          {/*
           * Bara editorului: titlu + acțiunile principale. Pe desktop rămâne
           * sticky în scroll-ul editorului; butonul de salvare trimite același
           * formular (atributul form), fără logică nouă.
           */}
          <div className={styles.editorBar}>
            <h3>{isCreating ? "Colecție nouă" : `Editează „${selected?.title || ""}”`}</h3>
            <span className={styles.actions}>
              {!isCreating && selected ? (
                <>
                  <span className={styles.status} data-status={selected.status}>
                    {STATUS_LABELS[selected.status] || selected.status}
                  </span>
                  <a className={styles.linkAction} href={`/colectie-vendor/${selected.slug}`} target="_blank" rel="noreferrer">
                    Vezi public
                  </a>
                  <button
                    type="button"
                    className={styles.secondary}
                    onClick={() => copyPublicLink(selected)}
                    disabled={!collectionPublicUrl(selected)}
                    title={collectionPublicUrl(selected) ? undefined : "Colecția e inactivă: pagina publică nu e disponibilă."}
                  >
                    {copiedId === selected.id ? "Link copiat" : "Copiază linkul"}
                  </button>
                  <button type="button" className={styles.secondary} onClick={openProductSearch}>
                    + Produse
                  </button>
                </>
              ) : null}
              <button
                type="submit"
                form="collection-settings-form"
                className={styles.primary}
                disabled={saving || settings.title.trim().length < 2}
              >
                {saving ? "Se salvează…" : isCreating ? "Creează" : "Salvează"}
              </button>
            </span>
          </div>

          {error ? <div className={styles.error}>{error}</div> : null}
          {notice ? <div className={styles.notice}>{notice}</div> : null}

          <StepHeading
            number="01"
            id="collection-step-1"
            title="Pasul 1 — Creează colecția"
            subtitle="Alege un nume, adaugă o descriere și stabilește detaliile colecției."
          />

          <section className={styles.card} ref={editorFormRef}>
            <form id="collection-settings-form" className={styles.settings} onSubmit={submitSettings}>
              {/* ---------- 1. Date generale ---------- */}
              <fieldset className={styles.group}>
                <legend className={styles.groupTitle}>Date generale</legend>

                <label className={styles.field}>
                  <span>Titlu</span>
                  <input
                    ref={titleInputRef}
                    value={settings.title}
                    maxLength={160}
                    placeholder="ex. Cadouri de toamnă"
                    onChange={(e) => setSettings((s) => ({ ...s, title: e.target.value }))}
                  />
                </label>

                <label className={styles.field}>
                  <span>Descriere</span>
                  <textarea
                    rows={3}
                    value={settings.description}
                    placeholder="Opțional - apare pe pagina publică a colecției"
                    onChange={(e) => setSettings((s) => ({ ...s, description: e.target.value }))}
                  />
                </label>

                <div className={styles.field}>
                  <span>Imagine de copertă</span>
                  {settings.coverImage ? (
                    <img src={settings.coverImage} alt="" className={styles.cover} />
                  ) : null}
                  <span className={styles.row}>
                    <input type="file" accept="image/*" onChange={uploadCover} disabled={uploadingCover} />
                    {settings.coverImage ? (
                      <button type="button" className={styles.secondary} onClick={() => setSettings((s) => ({ ...s, coverImage: "" }))}>
                        Elimină coperta
                      </button>
                    ) : null}
                    {uploadingCover ? <span className={styles.muted}>Se încarcă…</span> : null}
                  </span>
                </div>

                <div className={styles.checks}>
                  <label className={styles.check}>
                    <input
                      type="checkbox"
                      checked={settings.isActive}
                      onChange={(e) => setSettings((s) => ({ ...s, isActive: e.target.checked }))}
                    />
                    Colecție activă (vizibilă public)
                  </label>
                </div>
              </fieldset>

              {/* colecție nouă: modul de selecție stă în formular (după creare, în „Produsele din colecție”) */}
              {isCreating ? selectionModeOption() : null}

              {/* ---------- 2. Perioadă și reducere (accordion) ---------- */}
              <details
                className={styles.advanced}
                open={advancedOpen}
                onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
              >
                <summary className={styles.advancedSummary}>
                  <span>Perioadă și reducere</span>
                  <span className={styles.advancedMeta}>
                    {Number(settings.discountPercent) > 0 ? `-${settings.discountPercent}%` : "fără reducere"}
                    {settings.startsAt || settings.endsAt ? " · cu perioadă" : " · fără perioadă"}
                  </span>
                </summary>

                <div className={styles.advancedBody}>
                  <label className={styles.field}>
                    <span>Reducere pentru produsele tale (opțional, 0–{MAX_DISCOUNT_PERCENT}%)</span>
                    <input
                      type="number"
                      min={0}
                      max={MAX_DISCOUNT_PERCENT}
                      step={1}
                      value={settings.discountPercent}
                      onChange={(e) => setSettings((s) => ({ ...s, discountPercent: e.target.value }))}
                    />
                  </label>
                  <p className={styles.hint}>
                    Reducerea se aplică <strong>doar produselor tale</strong> din colecție și este
                    suportată de tine (nu de Artfest). Produsele altor magazine nu primesc această
                    reducere.
                  </p>

                  <div className={styles.row}>
                    <label className={styles.field}>
                      <span>Începe (opțional)</span>
                      <input
                        type="datetime-local"
                        value={settings.startsAt}
                        onChange={(e) => setSettings((s) => ({ ...s, startsAt: e.target.value }))}
                      />
                    </label>
                    <label className={styles.field}>
                      <span>Se termină (opțional)</span>
                      <input
                        type="datetime-local"
                        value={settings.endsAt}
                        onChange={(e) => setSettings((s) => ({ ...s, endsAt: e.target.value }))}
                      />
                    </label>
                  </div>
                  <p className={styles.hint}>
                    Fără perioadă, colecția e activă cât timp e bifată „activă”. În afara perioadei,
                    pagina rămâne publică, dar fără reducere și fără atribuirea comenzilor.
                  </p>
                </div>
              </details>

              <div className={styles.formActions}>
                <button type="submit" className={styles.primary} disabled={saving || settings.title.trim().length < 2}>
                  {saving
                    ? isCreating ? "Se creează…" : "Se salvează…"
                    : isCreating ? "Creează colecția" : "Salvează colecția"}
                </button>
                {!isCreating && selected ? (
                  <span className={styles.muted}>
                    Link public:{" "}
                    <a href={`/colectie-vendor/${selected.slug}`} target="_blank" rel="noreferrer">
                      /colectie-vendor/{selected.slug}
                    </a>
                  </span>
                ) : (
                  <span className={styles.muted}>După creare alegi produsele: ale tale și, opțional, de la alte magazine.</span>
                )}
              </div>
            </form>
          </section>

          <StepHeading
            number="02"
            id="collection-step-2"
            title="Pasul 2 — Adaugă produsele"
            subtitle="Alege produse din magazinul tău sau din tot Artfest. Poți selecta unul, mai multe sau toate rezultatele dorite."
          />

          {isCreating ? (
            <p className={styles.stepPending}>Salvează mai întâi colecția pentru a putea adăuga produse.</p>
          ) : null}

          {!isCreating && selected ? (
            <>
              {/* ---------- 3. Produsele din colecție: sursa + căutare + selecție (selectorul existent) ---------- */}
              <section
                className={`${styles.card} ${styles.productsSection}`}
                ref={searchSectionRef}
                aria-labelledby="collection-products-title"
              >
                <header className={styles.productsHead}>
                  <h3 id="collection-products-title">Produsele din colecție</h3>
                  <p className={styles.productsMoney}>
                    <HandCoins size={17} strokeWidth={1.75} aria-hidden="true" />
                    <span>
                      Produsele tale au comision Artfest redus. Pentru produsele altor creatori poți primi
                      remunerație din recomandare la comenzile eligibile; prețul, stocul și livrarea rămân ale lor.
                    </span>
                  </p>
                </header>

                {/* modul de selecție: manual (implicit) sau automat, la alegere explicită */}
                {selectionModeOption()}

                <CollectionProductPicker
                  key={`picker-${selectedId}-${allOwnActive ? "auto" : "manual"}`}
                  collectionId={selectedId}
                  allOwnActive={allOwnActive}
                  collectionCount={items.length}
                  maxProducts={selected?.maxProducts || 300}
                  focusSignal={pickerFocusSignal}
                  inputRef={searchInputRef}
                  onChanged={reloadAfterProductsChange}
                  onRequestModeChange={focusModeChoice}
                  pendingMode={pendingModeChange(selected, settings)?.to || null}
                />

              </section>

              {/* ---------- 4. Deja în colecție (selecție fixă, eliminare în masă) ---------- */}
              <section className={styles.card}>
                <CollectionItemsManager
                  key={`items-${selectedId}`}
                  collectionId={selectedId}
                  items={items}
                  allOwnActive={allOwnActive}
                  maxProducts={selected?.maxProducts || 300}
                  onChanged={reloadAfterProductsChange}
                  onAddClick={openProductSearch}
                />
              </section>
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}
