// src/pages/Admin/AdminVendorPlansPage/OnboardingInterestPanel.jsx
import { useEffect, useState } from "react";
import { api } from "../../../lib/api";
import panel from "./AdminSubscriptionBillingPanels.module.css";
import s from "./AdminVendorPlansPage.module.css";
import { DOMAIN_LABELS, INTEREST_LABELS, SITE_TYPE_LABELS, activePlanLabel, filterOptions } from "./onboardingInterest.js";

const PAGE = 50;
const date = (value) => new Date(value).toLocaleString("ro-RO", { dateStyle: "medium", timeStyle: "short" });

/** Ce au ales furnizorii la înregistrare, alături de planul pe care îl au efectiv. Doar citire. */
export default function OnboardingInterestPanel() {
  const [plan, setPlan] = useState("");
  const [skip, setSkip] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    setError("");
    api(`/api/admin/onboarding-choices?${new URLSearchParams({ ...(plan && { plan }), skip, take: PAGE })}`)
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(e?.message || "Nu am putut încărca preferințele."));
    return () => {
      alive = false;
    };
  }, [plan, skip]);

  const options = data?.ready ? filterOptions(data.counts) : [];
  const total = options.find((o) => o.code === plan)?.count || 0;

  return (
    <section className={panel.panel} aria-labelledby="interest-title">
      <h3 id="interest-title">Preferințe de la înregistrare</h3>
      <p className={panel.muted}>
        Interesul este doar o preferință, nu o plată. Apar numai furnizorii care au finalizat formularul de înregistrare în 3 pași.
      </p>
      {error && (
        <p className={panel.error} role="alert">
          {error}
        </p>
      )}
      {data && !data.ready && <p>Preferințele se salvează după aplicarea migrației 20261209120000_vendor_onboarding_choice.</p>}

      {data?.ready && (
        <>
          <div className={panel.row} role="group" aria-label="Filtru după abonamentul de interes">
            {options.map((o) => (
              <button
                key={o.code}
                type="button"
                className={`${panel.btn} ${plan === o.code ? panel.btnActive : ""}`}
                aria-pressed={plan === o.code}
                onClick={() => {
                  setPlan(o.code);
                  setSkip(0);
                }}
              >
                {o.label}
              </button>
            ))}
          </div>

          {data.items.length ? (
            <div className={s.tableWrap}>
              <table className={s.table}>
                <thead>
                  <tr>
                    <th>Furnizor</th>
                    <th>Domeniu</th>
                    <th>Site dorit</th>
                    <th>Interes exprimat</th>
                    <th>Data preferinței</th>
                    <th>Abonament activ</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((v) => (
                    <tr key={v.vendorId} className={s.row}>
                      <td>
                        <div className={s.vendorName}>{v.name}</div>
                        <div className={s.subText}>{v.email}</div>
                      </td>
                      <td>{DOMAIN_LABELS[v.businessDomain] || v.businessDomain}</td>
                      <td>{SITE_TYPE_LABELS[v.siteType] || v.siteType}</td>
                      <td>{INTEREST_LABELS[v.interestPlanCode] || v.interestPlanCode}</td>
                      <td>{date(v.expressedAt)}</td>
                      <td>
                        <span className={`${s.badge} ${{ paid: s.badgeSuccess, grace: s.badgeWarning }[v.activePlan.billing] || ""}`}>
                          {activePlanLabel(v.activePlan)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={panel.muted}>Nicio preferință {plan ? "pentru acest plan" : "înregistrată încă"}.</p>
          )}

          {total > PAGE && (
            <div className={panel.row}>
              <button type="button" className={panel.btn} disabled={!skip} onClick={() => setSkip(skip - PAGE)}>
                Înapoi
              </button>
              <button type="button" className={panel.btn} disabled={skip + PAGE >= total} onClick={() => setSkip(skip + PAGE)}>
                Înainte
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
