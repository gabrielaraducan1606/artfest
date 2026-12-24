// src/features/commissionPolicy/useCommissionPolicy.js
//
// Politica de comision în vigoare (GET /api/billing/plans -> commissionPolicy). Un răspuns e reutilizat
// 30 s între pagini. Până la primul răspuns: PENDING (niciun procent afișat, ca să nu apară o clipă
// procentele vechi sub politica nouă). Dacă cererea eșuează: politica actuală (conținutul existent).

import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { LEGACY_COMMISSION_POLICY, PENDING_COMMISSION_POLICY, normalizeCommissionPolicy } from "./commissionPolicyView.js";

export const COMMISSION_POLICY_URL = "/api/billing/plans";

const TTL_MS = 30_000;
let cache = { at: 0, promise: null, value: null };

const fresh = () => Date.now() - cache.at <= TTL_MS;

function loadCommissionPolicy() {
  if (!cache.promise || !fresh()) {
    const promise = api(COMMISSION_POLICY_URL)
      .then((response) => {
        const value = normalizeCommissionPolicy(response);
        if (cache.promise === promise) cache.value = value;
        return value;
      })
      .catch(() => {
        if (cache.promise === promise) cache = { at: 0, promise: null, value: null };
        return LEGACY_COMMISSION_POLICY;
      });
    cache = { at: Date.now(), promise, value: null };
  }
  return cache.promise;
}

export default function useCommissionPolicy() {
  const [policy, setPolicy] = useState(() => (cache.value && fresh() ? cache.value : PENDING_COMMISSION_POLICY));
  useEffect(() => {
    let alive = true;
    loadCommissionPolicy().then((p) => alive && setPolicy(p));
    return () => {
      alive = false;
    };
  }, []);
  return policy;
}
