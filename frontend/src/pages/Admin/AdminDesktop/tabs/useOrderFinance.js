import { useEffect, useState } from "react";
import { api } from "../../../../lib/api.js";

export const errorText = (e) => e?.data?.message || e?.message || "Datele nu au putut fi încărcate.";

/** Datele plății; `reload` le recitește din Stripe (după o rambursare sau o anulare). */
export function useOrderFinance(orderId, enabled) {
  const [state, setState] = useState({ data: null, error: "", loading: false });
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!orderId || !enabled) {
      setState({ data: null, error: "", loading: false });
      return undefined;
    }
    let active = true;
    setState((prev) => ({ ...prev, loading: true, error: "" }));
    api(`/api/admin/orders/${encodeURIComponent(orderId)}/finance`)
      .then((data) => active && setState({ data, error: "", loading: false }))
      .catch((e) => active && setState({ data: null, error: errorText(e), loading: false }));
    return () => {
      active = false;
    };
  }, [orderId, enabled, version]);

  return { ...state, reload: () => setVersion((v) => v + 1) };
}
