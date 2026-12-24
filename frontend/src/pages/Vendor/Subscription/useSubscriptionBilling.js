// src/pages/Vendor/Subscription/useSubscriptionBilling.js
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../lib/api";
import { needsReconcile } from "./subscriptionView.js";

const URL = "/api/billing/subscription";

/**
 * Abonamentul efectiv al vânzătorului. Starea vine doar de la server.
 * `reconcile` (doar paginile de abonament): o singură verificare la Stripe la deschidere, dacă e cazul;
 * altfel pagina ar arăta Basic, iar o nouă activare ar fi refuzată („Ai deja un abonament plătit”).
 */
export default function useSubscriptionBilling({ reconcile = false } = {}) {
  const [subscription, setSubscription] = useState(null);
  const [error, setError] = useState("");
  const reconciled = useRef(false);

  const reload = useCallback(async () => {
    setError("");
    try {
      setSubscription((await api(URL)).subscription);
    } catch (e) {
      setError(e?.message || "Nu am putut citi abonamentul.");
    }
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    if (!reconcile || reconciled.current || !needsReconcile(subscription)) return;
    reconciled.current = true;
    api(`${URL}/refresh`, { method: "POST", body: {} })
      .then((data) => data?.subscription && setSubscription(data.subscription))
      .catch(() => {}); // fără răspuns rămâne starea citită; plata se confirmă și prin webhook
  }, [reconcile, subscription]);

  const post = useCallback(async (path, body) => {
    const data = await api(`${URL}/${path}`, { method: "POST", body: body || {} });
    if (data?.subscription) setSubscription(data.subscription);
    return data;
  }, []);

  return { subscription, error, reload, post };
}

/** Doar procentele planului efectiv; null până se încarcă sau dacă serverul nu răspunde. */
export function useVendorCommissionRates() {
  return useSubscriptionBilling().subscription?.commissions || null;
}
