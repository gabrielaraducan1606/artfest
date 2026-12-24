// src/pages/Vendor/Settings/SettingsPage.jsx
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { api } from "../../../lib/api";
import {
  User as UserIcon,
  Shield,
  Trash2,
  RefreshCcw,
  Loader2,
  Bell,
  Megaphone,
  CreditCard,
  Truck,
  PauseCircle,
  PlayCircle,
  Crown,
  Store,
} from "lucide-react";
import settingsStyles from "./Settings.module.css";
import EasyboxLogisticsNote from "../../../components/Courier/EasyboxLogisticsNote.jsx";
import { shippingSetupAfterSave, shippingSetupWarning } from "./shippingSetupView.js";

import onboardingStyles from "../Onboarding/OnBoardingDetails/OnBoardingDetails.module.css";
import ProfileTab from "../Onboarding/OnBoardingDetails/tabs/ProfileTabBoarding.jsx";
import BillingTab from "../Onboarding/OnBoardingDetails/tabs/BillingTab.jsx";
import InvoicingSettings from "../../../components/Invoicing/InvoicingSettings.jsx";
import ConnectPayoutsTab from "../Onboarding/OnBoardingDetails/tabs/ConnectPayoutsTab.jsx";
import VendorSubscriptionPlans from "../Subscription/VendorSubscriptionPlans.jsx";
import SalesChannels from "./salesChannels/SalesChannels.jsx";
import IndependentStoresOverview from "../../../features/planServices/IndependentStoresOverview.jsx";

import MarketingPreferences from "../../User/MarketingPreferences/MarketingPreferences.jsx";
import CourierSettings from "./couriers/CourierSettings.jsx";
import SamedayStoreDelivery from "./couriers/SamedayStoreDelivery.jsx";
import { VENDOR_COURIER_ACCOUNTS_ENABLED } from "../../../config/features.js";

const VANITY_BASE = "www.artfest.ro";
const FORGOT_PASSWORD_URL = "/reset-parola";

function cls(...xs) {
  return xs.filter(Boolean).join(" ");
}

function Section({ icon, title, subtitle, children, right }) {
  return (
    <section className={settingsStyles.card}>
      <header className={settingsStyles.cardHead}>
        <div className={settingsStyles.cardTitle}>
          {icon}
          <div>
            <div className={settingsStyles.title}>{title}</div>
            {subtitle && <div className={settingsStyles.subtitle}>{subtitle}</div>}
          </div>
        </div>
        <div>{right}</div>
      </header>

      <div className={settingsStyles.cardBody}>{children}</div>
    </section>
  );
}

const slugify = (s = "") =>
  String(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");

function centsToRon(value) {
  if (value === null || value === undefined || value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return String(n / 100);
}

function ronToCents(value) {
  if (value === "" || value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

const isPhoneIntl = (value) =>
  /^\+[1-9]\d{7,14}$/.test(String(value || "").replace(/\s+/g, ""));

const isEmail = (value) =>
  /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(value || "").trim());

function EmbeddedOnboarding({ tab }) {
  const activeTab = ["profil", "facturare"].includes(tab) ? tab : "profil";

  const [services, setServices] = useState([]);
  const [err, setErr] = useState("");
  const [saveState, setSaveState] = useState({});
  const [saveError, setSaveError] = useState({});
  const [billingStatus, setBillingStatus] = useState("idle");
  const timers = useRef({});

  const fetchMyServices = useCallback(async () => {
    const d = await api("/api/vendors/me/services?includeProfile=1", {
      method: "GET",
    });

    return (d.items || []).map((s) => ({
      ...s,
      attributes: s.attributes || {},
      profile: {
        displayName: s.profile?.displayName || "",
        slug: s.profile?.slug || "",
        logoUrl: s.profile?.logoUrl || "",
        coverUrl: s.profile?.coverUrl || "",
        phone: s.profile?.phone || "",
        email: s.profile?.email || "",
        address: s.profile?.address || "",
        delivery: Array.isArray(s.profile?.delivery) ? s.profile.delivery : [],
        tagline: s.profile?.tagline || "",
        about: s.profile?.about || "",
        city: s.profile?.city || "",
        website: s.profile?.website || "",
        shortDescription: s.profile?.shortDescription || "",
      },
    }));
  }, []);

  useEffect(() => {
    (async () => {
      try {
        setServices(await fetchMyServices());
        setErr("");
      } catch (e) {
        setErr(e?.message || "Nu am putut încărca serviciile.");
      }
    })();
  }, [fetchMyServices]);

  function schedule(serviceId, fn, delay = 600) {
    if (timers.current[serviceId]) clearTimeout(timers.current[serviceId]);
    timers.current[serviceId] = setTimeout(fn, delay);
  }

  useEffect(() => {
    return () => {
      Object.values(timers.current || {}).forEach((t) => clearTimeout(t));
      timers.current = {};
    };
  }, []);

  const updateProfile = useCallback((idx, patch) => {
    setServices((prev) => {
      const next = [...prev];
      const s = { ...next[idx] };
      const p = { ...(s.profile || {}) };

      if (patch.displayName && !p.slug) p.slug = slugify(patch.displayName);
      Object.assign(p, patch);

      s.profile = p;
      next[idx] = s;

      const serviceId = s.id;
      if (serviceId) {
        setSaveState((m) => ({ ...m, [serviceId]: "saving" }));

        schedule(serviceId, async () => {
          try {
            await api(
              `/api/vendors/vendor-services/${encodeURIComponent(serviceId)}/profile`,
              {
                method: "PUT",
                body: { ...p, mirrorVendor: true },
              }
            );

            setSaveState((m) => ({ ...m, [serviceId]: "saved" }));
            setSaveError((m) => ({ ...m, [serviceId]: "" }));
          } catch (e) {
            setSaveState((m) => ({ ...m, [serviceId]: "error" }));
            setSaveError((m) => ({
              ...m,
              [serviceId]: e?.message || "Eroare la salvarea profilului",
            }));
          }
        });
      }

      return next;
    });
  }, []);

  const updateServiceBasics = useCallback((idx, patch) => {
    setServices((prev) => {
      const next = [...prev];
      const s = { ...next[idx] };

      next[idx] = {
        ...s,
        ...patch,
        attributes: { ...(s.attributes || {}), ...(patch.attributes || {}) },
      };

      const serviceId = s.id;
      if (serviceId) {
        setSaveState((m) => ({ ...m, [serviceId]: "saving" }));

        schedule(serviceId, async () => {
          try {
            const current = next[idx];

            await api(`/api/vendors/me/services/${encodeURIComponent(serviceId)}`, {
              method: "PATCH",
              body: {
                city: current?.city || "",
                attributes: current?.attributes || {},
              },
            });

            setSaveState((m) => ({ ...m, [serviceId]: "saved" }));
            setSaveError((m) => ({ ...m, [serviceId]: "" }));
          } catch (e) {
            setSaveState((m) => ({ ...m, [serviceId]: "error" }));
            setSaveError((m) => ({
              ...m,
              [serviceId]: e?.message || "Eroare la salvare",
            }));
          }
        });
      }

      return next;
    });
  }, []);

  const uploadFile = useCallback(async (file) => {
    const fd = new FormData();
    fd.append("file", file);

    const d = await api("/api/upload", {
      method: "POST",
      body: fd,
    });

    if (!d?.url) throw new Error("Upload eșuat");
    return d.url;
  }, []);

  const isSavingAny = useMemo(
    () => Object.values(saveState).some((s) => s === "saving"),
    [saveState]
  );

  return (
    <section className={onboardingStyles.wrap}>
      {activeTab === "profil" && (
        <ProfileTab
          services={services}
          vanityBase={VANITY_BASE}
          saveState={saveState}
          saveError={saveError}
          updateProfile={updateProfile}
          updateServiceBasics={updateServiceBasics}
          uploadFile={uploadFile}
          isSavingAny={isSavingAny}
          hasNameConflict={false}
          onContinue={() => {}}
          err={err}
          setErr={setErr}
        />
      )}

      {activeTab === "facturare" && (
        <BillingTab
          onSaved={() => {}}
          onStatusChange={setBillingStatus}
          canContinue={billingStatus === "saved"}
          onContinue={() => {}}
        />
      )}
    </section>
  );
}

function ShippingSettings() {
  const [services, setServices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState("");
  const [savingId, setSavingId] = useState("");
  const [savedId, setSavedId] = useState("");
  const [errors, setErrors] = useState({});

  const loadServices = useCallback(async () => {
    setLoading(true);
    setLoadErr("");

    try {
      const data = await api("/api/vendors/me/services?includeProfile=1", {
        method: "GET",
      });

      const items = (data?.items || []).map((service) => ({
        ...service,
        profile: {
          ...(service.profile || {}),
          address: service.profile?.address || "",
          phone: service.profile?.phone || "",
          email: service.profile?.email || "",
        },
        estimatedShippingFeeRon: centsToRon(
          service.estimatedShippingFeeCents
        ),
        freeShippingThresholdRon: centsToRon(
          service.freeShippingThresholdCents
        ),
        shippingNotes: service.shippingNotes || "",
      }));

      setServices(items);
    } catch (e) {
      setLoadErr(e?.message || "Nu am putut încărca datele de livrare.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadServices();
  }, [loadServices]);

  const updateService = useCallback((idx, patch) => {
    setServices((prev) => {
      const next = [...prev];
      next[idx] = {
        ...next[idx],
        ...patch,
        profile: {
          ...(next[idx]?.profile || {}),
          ...(patch.profile || {}),
        },
      };
      return next;
    });

    setErrors((prev) => {
      const next = { ...prev };
      delete next[services[idx]?.id];
      return next;
    });
  }, [services]);

  const validateService = useCallback((service) => {
    const address = String(service?.profile?.address || "").trim();
    const phone = String(service?.profile?.phone || "").replace(/\s+/g, "");
    const email = String(service?.profile?.email || "").trim();
    const shippingFee = service?.estimatedShippingFeeRon;
    const freeThreshold = service?.freeShippingThresholdRon;

    if (!address) return "Completează adresa pentru retururi.";
    if (!phone) return "Completează telefonul pentru retururi.";
    if (!isPhoneIntl(phone)) {
      return "Telefonul trebuie să fie în format internațional, de exemplu +40712345678.";
    }
    if (!email) return "Completează emailul pentru retururi.";
    if (!isEmail(email)) return "Emailul pentru retururi nu este valid.";
    if (shippingFee === "" || shippingFee === null || shippingFee === undefined) {
      return "Completează tariful tău de transport (sau 0 pentru transport gratuit).";
    }
    if (!Number.isFinite(Number(shippingFee)) || Number(shippingFee) < 0) {
      return "Tariful de transport trebuie să fie un număr pozitiv sau 0.";
    }
    if (
      freeThreshold !== "" &&
      freeThreshold !== null &&
      freeThreshold !== undefined &&
      (!Number.isFinite(Number(freeThreshold)) || Number(freeThreshold) < 0)
    ) {
      return "Pragul pentru transport gratuit trebuie să fie un număr pozitiv sau 0.";
    }

    return "";
  }, []);

  const saveService = useCallback(async (service) => {
    const serviceId = service?.id;
    if (!serviceId) return;

    const validationError = validateService(service);
    if (validationError) {
      setErrors((prev) => ({ ...prev, [serviceId]: validationError }));
      return;
    }

    const address = String(service.profile?.address || "").trim();
    const phone = String(service.profile?.phone || "").replace(/\s+/g, "");
    const email = String(service.profile?.email || "").trim();

    setSavingId(serviceId);
    setSavedId("");
    setErrors((prev) => ({ ...prev, [serviceId]: "" }));

    try {
      await api(
        `/api/vendors/vendor-services/${encodeURIComponent(serviceId)}/profile`,
        {
          method: "PUT",
          body: {
            ...(service.profile || {}),
            address,
            phone,
            email,
            mirrorVendor: true,
          },
        }
      );

      await api(`/api/vendors/me/services/${encodeURIComponent(serviceId)}`, {
        method: "PATCH",
        body: {
          estimatedShippingFeeCents: ronToCents(
            service.estimatedShippingFeeRon
          ),
          freeShippingThresholdCents: ronToCents(
            service.freeShippingThresholdRon
          ),
          shippingNotes: String(service.shippingNotes || "").trim() || null,
        },
      });

      setSavedId(serviceId);
      // starea livrării după salvare (tariful de rezervă e validat obligatoriu mai sus)
      const savedFeeCents = ronToCents(service.estimatedShippingFeeRon);
      setServices((prev) =>
        prev.map((s) =>
          s.id === serviceId ? { ...s, shippingSetup: shippingSetupAfterSave(s.shippingSetup, savedFeeCents) } : s
        )
      );
      setTimeout(() => {
        setSavedId((current) => (current === serviceId ? "" : current));
      }, 2500);
    } catch (e) {
      setErrors((prev) => ({
        ...prev,
        [serviceId]:
          e?.data?.message ||
          e?.data?.error ||
          e?.message ||
          "Nu am putut salva datele de livrare.",
      }));
    } finally {
      setSavingId("");
    }
  }, [validateService]);

  if (loading) {
    return (
      <div className={settingsStyles.loading}>
        <Loader2 className={settingsStyles.spin} size={18} /> Se încarcă datele
        de livrare…
      </div>
    );
  }

  if (loadErr) {
    return (
      <Section
        icon={<Truck size={18} />}
        title="Livrare și retururi"
        subtitle="Configurează costurile de transport și datele folosite pentru retururi."
        right={
          <button
            type="button"
            className={settingsStyles.primary}
            onClick={loadServices}
          >
            Reîncearcă
          </button>
        }
      >
        <div className={settingsStyles.error}>{loadErr}</div>
      </Section>
    );
  }

  if (services.length === 0) {
    return (
      <Section
        icon={<Truck size={18} />}
        title="Livrare și retururi"
        subtitle="Configurează costurile de transport și datele folosite pentru retururi."
      >
        <div className={settingsStyles.warn}>
          Nu am găsit niciun magazin asociat contului tău.
        </div>
      </Section>
    );
  }

  return (
    <div className={settingsStyles.grid1}>
      {services.map((service, idx) => {
        const serviceId = service.id;
        const isSaving = savingId === serviceId;
        const isSaved = savedId === serviceId;
        const error = errors[serviceId];
        const storeName =
          service.profile?.displayName || service.name || "Magazinul meu";
        const setupWarning = shippingSetupWarning(service.shippingSetup);

        return (
          <Section
            key={serviceId}
            icon={<Truck size={18} />}
            title={`Livrare și retururi – ${storeName}`}
            subtitle="Aceste informații pot fi modificate oricând și sunt folosite la comenzile magazinului."
            right={
              <button
                type="button"
                className={settingsStyles.primary}
                onClick={() => saveService(service)}
                disabled={isSaving}
              >
                {isSaving ? "Se salvează…" : "Salvează"}
              </button>
            }
          >
            <div className={settingsStyles.grid1}>
              <EasyboxLogisticsNote />
              {setupWarning ? (
                <div className={settingsStyles.warn} role="status" data-testid="shipping-setup-incomplete">
                  <strong>{setupWarning.title}</strong>
                  <div>{setupWarning.message}</div>
                </div>
              ) : null}
              <div className={settingsStyles.title}>Informații de livrare</div>

              <div className={settingsStyles.grid2}>
                <label className={settingsStyles.field}>
                  <span>Tariful tău de transport (lei) *</span>
                  <input
                    className={settingsStyles.input}
                    type="number"
                    min="0"
                    step="0.01"
                    value={service.estimatedShippingFeeRon}
                    onChange={(e) =>
                      updateService(idx, {
                        estimatedShippingFeeRon: e.target.value,
                      })
                    }
                    placeholder="Ex: 25"
                  />
                  <small className={settingsStyles.hint}>
                    Ce plătește clientul când alege livrarea prin curierul tău. Scrie 0 doar dacă oferi transport gratuit. Livrarea Sameday prin Artfest are tarifele ei, stabilite de Artfest.
                  </small>
                </label>

                <label className={settingsStyles.field}>
                  <span>Transport gratuit de la (lei)</span>
                  <input
                    className={settingsStyles.input}
                    type="number"
                    min="0"
                    step="0.01"
                    value={service.freeShippingThresholdRon}
                    onChange={(e) =>
                      updateService(idx, {
                        freeShippingThresholdRon: e.target.value,
                      })
                    }
                    placeholder="Ex: 300 sau lasă gol"
                  />
                </label>
              </div>

              <label className={settingsStyles.field}>
                <span>Mențiuni livrare</span>
                <textarea
                  className={settingsStyles.input}
                  rows={4}
                  value={service.shippingNotes}
                  onChange={(e) =>
                    updateService(idx, { shippingNotes: e.target.value })
                  }
                  placeholder="Ex: Livrare estimativă în 1–3 zile lucrătoare. Pentru produsele voluminoase, costul poate diferi."
                />
              </label>

              <div className={settingsStyles.title} style={{ marginTop: 8 }}>
                Date pentru retururi
              </div>

              <label className={settingsStyles.field}>
                <span>Adresă retururi / punct de lucru *</span>
                <input
                  className={settingsStyles.input}
                  value={service.profile?.address || ""}
                  onChange={(e) =>
                    updateService(idx, {
                      profile: { address: e.target.value },
                    })
                  }
                  placeholder="Localitate, stradă și număr, județ"
                  autoComplete="street-address"
                />
                <span className={settingsStyles.subtitle}>
                  Adresa este folosită pentru retururi și nu este afișată public.
                </span>
              </label>

              <div className={settingsStyles.grid2}>
                <label className={settingsStyles.field}>
                  <span>Telefon retururi *</span>
                  <input
                    className={settingsStyles.input}
                    value={service.profile?.phone || ""}
                    onChange={(e) =>
                      updateService(idx, {
                        profile: {
                          phone: e.target.value.replace(/\s+/g, ""),
                        },
                      })
                    }
                    placeholder="Ex: +40712345678"
                    inputMode="tel"
                    autoComplete="tel"
                  />
                </label>

                <label className={settingsStyles.field}>
                  <span>Email retururi *</span>
                  <input
                    className={settingsStyles.input}
                    type="email"
                    value={service.profile?.email || ""}
                    onChange={(e) =>
                      updateService(idx, {
                        profile: { email: e.target.value },
                      })
                    }
                    placeholder="retururi@brand.ro"
                    autoComplete="email"
                  />
                </label>
              </div>

              {error && (
                <div className={settingsStyles.error} role="alert">
                  {error}
                </div>
              )}

              {isSaved && (
                <div className={settingsStyles.success}>
                  ✅ Datele de livrare și retur au fost salvate.
                </div>
              )}

              <SamedayStoreDelivery serviceId={serviceId} styles={settingsStyles} />
            </div>
          </Section>
        );
      })}
    </div>
  );
}

/*
 * "Pune magazinul pe pauză" / "Reactivează magazinul" - reutilizează
 * STRICT mecanismul existent (audit Setări Vendor, 2026-09-04):
 * POST /api/vendors/me/services/:id/deactivate și /activate (deja
 * folosite din Desktop.jsx, "Activează"/"Dezactivează" per serviciu).
 * Aici ne interesează DOAR serviciul de tip "products" - acela e
 * "magazinul" cu pagină publică (/magazin/:slug), verificat direct
 * în vendorStoreRoutes.js/publicStoreRoutes.js. Niciun endpoint nou,
 * niciun câmp Prisma nou.
 */
function StoreAvailability() {
  const [service, setService] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionErr, setActionErr] = useState("");
  const [missingFields, setMissingFields] = useState([]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadErr("");

    try {
      const data = await api("/api/vendors/me/services?includeProfile=1", {
        method: "GET",
      });

      const items = Array.isArray(data?.items) ? data.items : [];

      const productsService =
        items.find(
          (s) => (s?.type?.code || s?.typeCode) === "products"
        ) || null;

      setService(productsService);
    } catch (e) {
      setLoadErr(
        e?.data?.message || e?.message || "Nu am putut încărca starea magazinului."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const isActive = !!(service?.isActive && service?.status === "ACTIVE");

  const onPause = useCallback(async () => {
    if (!service?.id) return;

    const confirmed = window.confirm(
      "Vrei să pui magazinul pe pauză?\n\nMagazinul și produsele nu vor mai fi vizibile public, dar datele, comenzile și mesajele tale rămân intacte. Îl poți reactiva oricând."
    );

    if (!confirmed) return;

    setBusy(true);
    setActionErr("");
    setMissingFields([]);

    try {
      await api(
        `/api/vendors/me/services/${encodeURIComponent(service.id)}/deactivate`,
        { method: "POST" }
      );

      await load();
    } catch (e) {
      setActionErr(
        e?.data?.message || e?.message || "Nu am putut pune magazinul pe pauză."
      );
    } finally {
      setBusy(false);
    }
  }, [service, load]);

  const onReactivate = useCallback(async () => {
    if (!service?.id) return;

    setBusy(true);
    setActionErr("");
    setMissingFields([]);

    try {
      await api(
        `/api/vendors/me/services/${encodeURIComponent(service.id)}/activate`,
        { method: "POST" }
      );

      await load();
    } catch (e) {
      if (e?.data?.error === "missing_required_fields_profile") {
        setMissingFields(Array.isArray(e.data.missing) ? e.data.missing : []);
        setActionErr(
          "Nu poți reactiva magazinul până nu completezi datele lipsă din profilul magazinului (mai jos, în secțiunea Profil magazin)."
        );
      } else {
        setActionErr(
          e?.data?.message || e?.message || "Nu am putut reactiva magazinul."
        );
      }
    } finally {
      setBusy(false);
    }
  }, [service, load]);

  if (loading) {
    return (
      <div className={settingsStyles.loading}>
        <Loader2 className={settingsStyles.spin} size={18} /> Se încarcă disponibilitatea magazinului…
      </div>
    );
  }

  if (loadErr) {
    return (
      <Section
        icon={<PauseCircle size={18} />}
        title="Disponibilitatea magazinului"
        right={
          <button
            type="button"
            className={settingsStyles.primary}
            onClick={load}
          >
            Reîncearcă
          </button>
        }
      >
        <div className={settingsStyles.error}>{loadErr}</div>
      </Section>
    );
  }

  if (!service) {
    return null;
  }

  return (
    <Section
      icon={isActive ? <PlayCircle size={18} /> : <PauseCircle size={18} />}
      title="Disponibilitatea magazinului"
      subtitle={
        isActive
          ? "Magazinul tău e vizibil public momentan."
          : "Magazinul tău este momentan pe pauză."
      }
      right={
        <span
          className={settingsStyles.title}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {isActive ? "🟢 Magazin activ" : "⏸ Magazin pe pauză"}
        </span>
      }
    >
      <div className={settingsStyles.grid1}>
        <div>
          {isActive
            ? "Magazinul și produsele tale nu vor mai fi vizibile public, dar vei putea continua să îți administrezi comenzile și mesajele și îl poți reactiva oricând."
            : "Magazinul tău este momentan pe pauză. Îl poți reactiva oricând."}
        </div>

        {isActive ? (
          <button
            type="button"
            className={settingsStyles.fpBtn}
            onClick={onPause}
            disabled={busy}
          >
            {busy ? "Se pune pe pauză…" : "Pune magazinul pe pauză"}
          </button>
        ) : (
          <button
            type="button"
            className={settingsStyles.primary}
            onClick={onReactivate}
            disabled={busy}
          >
            {busy ? "Se reactivează…" : "Reactivează magazinul"}
          </button>
        )}

        {actionErr && (
          <div className={settingsStyles.error} role="alert">
            {actionErr}

            {missingFields.length > 0 && (
              <ul style={{ margin: "8px 0 0 18px" }}>
                {missingFields.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Section>
  );
}

export default function SettingsPage() {
  const [loading, setLoading] = useState(true);

  const prefsLoadedRef = useRef(false);
  const [meEmail, setMeEmail] = useState("");

  const [prefs, setPrefs] = useState({
    emailOnNewOrder: true,
  });

  const [prefsSaving, setPrefsSaving] = useState(false);
  const [prefsSaved, setPrefsSaved] = useState(false);

  const tabs = [
    { key: "profile", label: "Profil magazin", icon: <UserIcon size={16} /> },
    { key: "shipping", label: "Livrare și retururi", icon: <Truck size={16} /> },
    { key: "notifications", label: "Notificări", icon: <Bell size={16} /> },
    { key: "marketing", label: "Marketing", icon: <Megaphone size={16} /> },
    { key: "security", label: "Securitate", icon: <Shield size={16} /> },
    { key: "billing", label: "Date facturare", icon: <UserIcon size={16} /> },
    { key: "subscription", label: "Abonament și plăți", icon: <Crown size={16} /> },
    { key: "channels", label: "Marketplace și magazine", icon: <Store size={16} /> },
    { key: "payouts", label: "Încasări Stripe", icon: <CreditCard size={16} /> },
    { key: "danger", label: "Ștergere cont", icon: <Trash2 size={16} /> },
  ];

  const allowedTabs = [
    "profile",
    "shipping",
    "notifications",
    "marketing",
    "security",
    "billing",
    "subscription",
    "channels",
    "payouts",
    "danger",
  ];

  const resolveTab = (t) => {
    if (t === "facturare") return "billing";
    if (t === "plata" || t === "abonament") return "subscription";
    if (t === "incasari" || t === "stripe") return "payouts";
    if (t === "canale" || t === "marketplace") return "channels";

    if (t && allowedTabs.includes(t)) return t;

    return "profile";
  };

  const [active, setActive] = useState(() =>
    resolveTab(new URLSearchParams(window.location.search).get("tab"))
  );

  /*
   * Navigare către /setari?tab=... când pagina e DEJA montată (ex. „Curieri”
   * din meniu, pe /setari?tab=profile) - componenta nu se remontează, deci
   * tab-ul se sincronizează din locația router-ului. location.key acoperă și
   * click-ul repetat pe același link (setTab folosește replaceState, pe care
   * router-ul nu îl vede).
   */
  const location = useLocation();
  useEffect(() => {
    const t = new URLSearchParams(location.search).get("tab");
    if (t) setActive(resolveTab(t));
    // resolveTab/allowedTabs sunt constante în practică
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search, location.key]);

  const setTab = useCallback((key) => {
    setActive(key);

    const url = new URL(window.location.href);
    url.searchParams.set("tab", key);
    window.history.replaceState(null, "", url.toString());
  }, []);

  const load = useCallback(async () => {
    setLoading(true);

    try {
      const d = await api("/api/auth/me").catch(() => null);
      const email = d?.user?.email || d?.email || "";
      setMeEmail(email || "");

      const notif = await api("/api/vendor/settings/notifications").catch(() => null);

      if (notif && typeof notif.emailOnNewOrder === "boolean") {
        setPrefs({
          emailOnNewOrder: notif.emailOnNewOrder,
        });
        prefsLoadedRef.current = true;
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (loading || !prefsLoadedRef.current) return;

    const t = setTimeout(async () => {
      try {
        setPrefsSaving(true);

        await api("/api/vendor/settings/notifications", {
          method: "PATCH",
          body: prefs,
        });

        setPrefsSaved(true);

        setTimeout(() => {
          setPrefsSaved(false);
        }, 2000);
      } catch (e) {
        console.error(e);
      } finally {
        setPrefsSaving(false);
      }
    }, 500);

    return () => clearTimeout(t);
  }, [prefs, loading]);

  const [oldPass, setOldPass] = useState("");
  const [newPass, setNewPass] = useState("");
  const [newPass2, setNewPass2] = useState("");
  const [savingPass, setSavingPass] = useState(false);
  const [passOk, setPassOk] = useState(false);
  const [passErr, setPassErr] = useState("");

  const MIN_LEN = 6;

  const canSavePass =
    oldPass.length > 0 &&
    newPass.length >= MIN_LEN &&
    newPass2.length >= MIN_LEN &&
    newPass === newPass2 &&
    !savingPass;

  const changePassword = useCallback(async () => {
    setPassErr("");
    setPassOk(false);

    if (newPass.length < MIN_LEN) {
      setPassErr(`Parola trebuie să aibă cel puțin ${MIN_LEN} caractere.`);
      return;
    }

    if (newPass !== newPass2) {
      setPassErr("Parolele nu se potrivesc.");
      return;
    }

    setSavingPass(true);

    try {
      await api("/api/account/change-password", {
        method: "POST",
        body: { currentPassword: oldPass, newPassword: newPass },
      });

      setPassOk(true);
      setOldPass("");
      setNewPass("");
      setNewPass2("");
    } catch (e) {
      const serverMsg =
        e?.data?.message ||
        (e?.data?.error === "invalid_current_password" &&
          "Parola curentă nu este corectă.") ||
        (e?.data?.error === "same_as_current" &&
          "Parola nouă nu poate fi identică cu parola curentă.") ||
        (e?.data?.error === "password_reused" &&
          "Nu poți reutiliza una dintre ultimele parole.") ||
        e?.message ||
        "Nu am putut schimba parola.";

      setPassErr(serverMsg);
      setPassOk(false);
    } finally {
      setSavingPass(false);
    }
  }, [oldPass, newPass, newPass2]);

  const [fpSending, setFpSending] = useState(false);
  const [fpOk, setFpOk] = useState(false);
  const [fpErr, setFpErr] = useState("");

  const requestPasswordReset = useCallback(async () => {
    setFpErr("");
    setFpOk(false);
    setFpSending(true);

    try {
      await api("/api/vendor/settings/security/password-reset/request", {
        method: "POST",
        body: {},
      });

      setFpOk(true);
    } catch (e) {
      setFpErr(
        e?.data?.message ||
          e?.message ||
          "Nu am putut trimite linkul de resetare. Încearcă din nou."
      );
      setFpOk(false);
    } finally {
      setFpSending(false);
    }
  }, []);

  const [newEmail, setNewEmail] = useState("");
  const [emailCurrentPass, setEmailCurrentPass] = useState("");
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailOk, setEmailOk] = useState(false);
  const [emailErr, setEmailErr] = useState("");
  const [pendingEmailInfo, setPendingEmailInfo] = useState("");

  const canSaveEmail =
    newEmail.trim().length > 0 &&
    emailCurrentPass.trim().length > 0 &&
    !emailSaving;

  const changeEmail = useCallback(async () => {
    setEmailErr("");
    setEmailOk(false);
    setPendingEmailInfo("");

    const emailTrimmed = newEmail.trim().toLowerCase();

    if (!emailTrimmed.includes("@") || !emailTrimmed.includes(".")) {
      setEmailErr("Te rugăm să introduci un email valid.");
      return;
    }

    if (meEmail && emailTrimmed === meEmail.toLowerCase()) {
      setEmailErr("Emailul nou este identic cu cel curent.");
      return;
    }

    setEmailSaving(true);

    try {
      const d = await api("/api/vendor/settings/account/change-email", {
        method: "POST",
        body: {
          currentPassword: emailCurrentPass,
          newEmail: emailTrimmed,
        },
      });

      const pending = d?.pendingEmail || emailTrimmed;

      setPendingEmailInfo(pending);
      setNewEmail("");
      setEmailCurrentPass("");
      setEmailOk(true);
    } catch (e) {
      const msg =
        e?.data?.message ||
        (e?.data?.error === "invalid_current_password" &&
          "Parola curentă nu este corectă.") ||
        (e?.data?.error === "email_taken" &&
          "Există deja un cont cu acest email.") ||
        (e?.data?.error === "same_email" &&
          "Emailul nou este identic cu cel curent.") ||
        e?.message ||
        "Nu am putut schimba emailul.";

      setEmailErr(msg);
      setEmailOk(false);
    } finally {
      setEmailSaving(false);
    }
  }, [newEmail, emailCurrentPass, meEmail]);

  const [deactivateSending, setDeactivateSending] = useState(false);
  const [deactivateOk, setDeactivateOk] = useState(false);
  const [deactivateErr, setDeactivateErr] = useState("");

  const onRequestDeactivateVendor = useCallback(async () => {
    setDeactivateErr("");
    setDeactivateOk(false);

    const confirmed = window.confirm(
      "Șterge contul definitiv?\n\nAceastă acțiune este ireversibilă. Datele personale și informațiile magazinului vor fi anonimizate, contul va fi blocat, iar produsele nu vor mai fi active. Contul nu poate fi reactivat după finalizare. Confirmarea se face prin email."
    );

    if (!confirmed) return;

    setDeactivateSending(true);

    try {
      await api("/api/vendor/settings/account/deactivate/request", {
        method: "POST",
        body: { reason: "" },
      });

      setDeactivateOk(true);
    } catch (e) {
      setDeactivateErr(
        e?.data?.message ||
          e?.message ||
          "Nu am putut trimite emailul de confirmare. Încearcă din nou."
      );
    } finally {
      setDeactivateSending(false);
    }
  }, []);

  return (
    <div className={settingsStyles.wrap}>
      <aside className={settingsStyles.sidebar}>
        <div className={settingsStyles.sideHead}>
          <div className={settingsStyles.sideTitle}>Setări cont</div>

          <button
            className={settingsStyles.iconBtn}
            onClick={load}
            title="Reîncarcă"
            type="button"
          >
            <RefreshCcw size={16} />
          </button>
        </div>

        <nav className={settingsStyles.tabs}>
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              className={cls(
                settingsStyles.tab,
                active === t.key && settingsStyles.active
              )}
              onClick={() => setTab(t.key)}
            >
              {t.icon} {t.label}
            </button>
          ))}
        </nav>
      </aside>

      <main className={settingsStyles.content}>
        {loading && (
          <div className={settingsStyles.loading}>
            <Loader2 className={settingsStyles.spin} size={18} /> Se încarcă…
          </div>
        )}

        {!loading && active === "profile" && (
          <>
            <StoreAvailability />
            <EmbeddedOnboarding tab="profil" />
          </>
        )}

        {!loading && active === "shipping" && (
          <div className={settingsStyles.grid1}>
            <ShippingSettings />
            {/* Curieri conectați + adrese de ridicare: ascunse - curierat
                centralizat, contul de curier e al Artfest (config/features.js) */}
            {VENDOR_COURIER_ACCOUNTS_ENABLED && <CourierSettings />}
          </div>
        )}

        {!loading && active === "notifications" && (
          <Section
            icon={<Bell size={18} />}
            title="Notificări panou vendor"
            subtitle="Notificările sunt informative: îți arătăm ce evenimente importante generează alerte în Artfest. Nu e nevoie să le configurezi. Emailurile esențiale (comenzi, plăți, securitate) vor fi trimise în continuare."
          >
            <div className={settingsStyles.grid1}>
              <div className={settingsStyles.card} style={{ padding: 12 }}>
                <div className={settingsStyles.title}>Primești notificări când:</div>

                <ul style={{ margin: "10px 0 0 18px" }}>
                  <li>Ai activitate pe comenzi / rezervări.</li>
                  <li>Primești recenzii noi la magazin sau produse.</li>
                  <li>Primești comentarii noi la produse.</li>
                  <li>Primești mesaje / lead-uri de la clienți.</li>
                  <li>Primești urmăritori noi.</li>
                </ul>
              </div>

              <div className={settingsStyles.card} style={{ padding: 12 }}>
                <div className={settingsStyles.title}>Detalii notificări</div>

                <ul style={{ margin: "10px 0 0 18px" }}>
                  <li>
                    <strong>Recenzii magazin:</strong>{" "}
                    <code>/magazin/:slug#review-:id</code>
                  </li>
                  <li>
                    <strong>Recenzii produs:</strong>{" "}
                    <code>/produs/:id#review-:id</code>
                  </li>
                  <li>
                    <strong>Comentarii produs:</strong>{" "}
                    <code>/produs/:id#comment-:id</code>
                  </li>
                  <li>
                    <strong>Mesaje:</strong>{" "}
                    <code>/cont/mesaje?threadId=:id</code>
                  </li>
                  <li>
                    <strong>Comenzi:</strong> <code>/comanda/:id</code>
                  </li>
                </ul>
              </div>
            </div>
          </Section>
        )}

        {!loading && active === "marketing" && (
          <MarketingPreferences
            vendorExtra={
              <div className={settingsStyles.card} style={{ marginBottom: 20 }}>
                <div className={settingsStyles.title}>Preferințe email vendor</div>

                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    marginTop: 18,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={prefs.emailOnNewOrder}
                    onChange={(e) =>
                      setPrefs((p) => ({
                        ...p,
                        emailOnNewOrder: e.target.checked,
                      }))
                    }
                  />

                  <div>
                    <div style={{ fontWeight: 600 }}>Email comandă nouă</div>

                    <div style={{ fontSize: 13, opacity: 0.7, marginTop: 2 }}>
                      Primești email când un client plasează o comandă.
                    </div>
                  </div>
                </label>

                {prefsSaving && (
                  <div className={settingsStyles.subtitle} style={{ marginTop: 12 }}>
                    Se salvează preferințele…
                  </div>
                )}

                {prefsSaved && (
                  <div className={settingsStyles.success} style={{ marginTop: 12 }}>
                    ✅ Preferințele au fost salvate.
                  </div>
                )}
              </div>
            }
          />
        )}

        {!loading && active === "billing" && (
          <>
            <EmbeddedOnboarding tab="facturare" />
            <InvoicingSettings />
          </>
        )}

        {/*
          Abonamente BASIC / PRO / BUSINESS: stare, plăți, schimbare, anulare.
        */}
        {!loading && active === "subscription" && <VendorSubscriptionPlans />}

        {!loading && active === "channels" && (
          <>
            {/* administrarea permanentă a magazinelor independente și a domeniilor (o fișă pe magazin) */}
            <IndependentStoresOverview />
            <SalesChannels />
          </>
        )}

        {!loading && active === "payouts" && <ConnectPayoutsTab />}

        {!loading && active === "security" && (
          <>
            <Section
              icon={<Shield size={18} />}
              title="Securitate – Parolă"
              subtitle="Schimbă parola sau trimite un link de resetare pe email."
              right={
                <button
                  className={settingsStyles.primary}
                  onClick={changePassword}
                  disabled={!canSavePass}
                  type="button"
                >
                  {savingPass ? "Se salvează…" : "Salvează parola"}
                </button>
              }
            >
              <div className={settingsStyles.grid1}>
                <label className={settingsStyles.field}>
                  <span>Parola curentă</span>
                  <input
                    className={settingsStyles.input}
                    type="password"
                    value={oldPass}
                    onChange={(e) => setOldPass(e.target.value)}
                    placeholder="Parola actuală"
                  />
                </label>

                <div className={settingsStyles.grid2}>
                  <label className={settingsStyles.field}>
                    <span>Parolă nouă</span>
                    <input
                      className={settingsStyles.input}
                      type="password"
                      value={newPass}
                      onChange={(e) => setNewPass(e.target.value)}
                      placeholder={`Cel puțin ${MIN_LEN} caractere`}
                    />
                  </label>

                  <label className={settingsStyles.field}>
                    <span>Confirmă parola nouă</span>
                    <input
                      className={settingsStyles.input}
                      type="password"
                      value={newPass2}
                      onChange={(e) => setNewPass2(e.target.value)}
                      placeholder="Repetă parola nouă"
                    />
                  </label>
                </div>

                {newPass && newPass.length < MIN_LEN && (
                  <div className={settingsStyles.warn}>
                    Parola trebuie să aibă cel puțin {MIN_LEN} caractere.
                  </div>
                )}

                {newPass2 && newPass && newPass !== newPass2 && (
                  <div className={settingsStyles.warn}>Parolele nu se potrivesc.</div>
                )}

                {passErr && (
                  <div className={settingsStyles.error} role="alert">
                    {passErr}
                  </div>
                )}

                {passOk && (
                  <div className={settingsStyles.success}>
                    ✅ Parola a fost schimbată cu succes.
                  </div>
                )}

                <div className={settingsStyles.fpBox}>
                  <div>
                    <div className={settingsStyles.fpTitle}>Ai uitat parola?</div>
                    <div className={settingsStyles.subtitle}>
                      Trimitem un link de resetare pe emailul contului tău.
                    </div>
                  </div>

                  <button
                    type="button"
                    className={settingsStyles.fpBtn}
                    onClick={requestPasswordReset}
                    disabled={fpSending}
                  >
                    {fpSending ? "Se trimite…" : "Trimite link de resetare"}
                  </button>
                </div>

                {fpOk && (
                  <div className={settingsStyles.success}>
                    ✅ Ți-am trimis un email cu linkul de resetare. Verifică Inbox / Spam.
                  </div>
                )}

                {fpErr && (
                  <div className={settingsStyles.error} role="alert">
                    {fpErr}
                  </div>
                )}

                <a href={FORGOT_PASSWORD_URL} className={settingsStyles.fpLink}>
                  Am uitat parola
                </a>
              </div>
            </Section>

            <Section
              icon={<UserIcon size={18} />}
              title="Email de conectare"
              subtitle="Schimbă adresa de email folosită pentru login. Confirmarea se face prin email."
              right={
                <button
                  className={settingsStyles.primary}
                  onClick={changeEmail}
                  disabled={!canSaveEmail}
                  type="button"
                >
                  {emailSaving ? "Se salvează…" : "Salvează emailul"}
                </button>
              }
            >
              <div className={settingsStyles.grid1}>
                <label className={settingsStyles.field}>
                  <span>Email curent</span>
                  <input
                    className={settingsStyles.input}
                    type="email"
                    value={meEmail || ""}
                    disabled
                  />
                </label>

                <label className={settingsStyles.field}>
                  <span>Email nou</span>
                  <input
                    className={settingsStyles.input}
                    type="email"
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    placeholder="exemplu@domeniu.ro"
                  />
                </label>

                <label className={settingsStyles.field}>
                  <span>Parola curentă</span>
                  <input
                    className={settingsStyles.input}
                    type="password"
                    value={emailCurrentPass}
                    onChange={(e) => setEmailCurrentPass(e.target.value)}
                    placeholder="Introdu parola pentru confirmare"
                  />
                </label>

                {emailErr && (
                  <div className={settingsStyles.error} role="alert">
                    {emailErr}
                  </div>
                )}

                {emailOk && (
                  <div className={settingsStyles.success}>
                    ✅ Ți-am trimis un email de confirmare la{" "}
                    <strong>{pendingEmailInfo}</strong>. Accesează linkul din email pentru a
                    finaliza schimbarea.
                  </div>
                )}
              </div>
            </Section>
          </>
        )}

        {!loading && active === "danger" && (
          <Section
            icon={<Trash2 size={18} />}
            title="Zonă periculoasă"
            subtitle="Acțiuni ireversibile."
          >
            <div className={settingsStyles.danger}>
              <div>
                <div className={settingsStyles.title}>
                  Șterge contul definitiv
                </div>

                <div className={settingsStyles.subtitle}>
                  Această acțiune este ireversibilă. Datele personale și informațiile
                  magazinului vor fi anonimizate, contul va fi blocat, iar produsele nu
                  vor mai fi active. Contul nu poate fi reactivat după finalizare.
                  Dacă vrei doar să ascunzi temporar magazinul, fără să pierzi nimic,
                  folosește „Pune magazinul pe pauză” din tab-ul Profil magazin.
                </div>
              </div>

              <button
                type="button"
                className={settingsStyles.dangerBtn}
                onClick={onRequestDeactivateVendor}
                disabled={deactivateSending}
              >
                {deactivateSending ? "Se trimite…" : "Șterge contul definitiv"}
              </button>
            </div>

            {deactivateOk && (
              <div className={settingsStyles.success} style={{ marginTop: 12 }}>
                ✅ Ți-am trimis un email cu linkul de confirmare.
              </div>
            )}

            {deactivateErr && (
              <div className={settingsStyles.error} role="alert" style={{ marginTop: 12 }}>
                {deactivateErr}
              </div>
            )}
          </Section>
        )}
      </main>
    </div>
  );
}