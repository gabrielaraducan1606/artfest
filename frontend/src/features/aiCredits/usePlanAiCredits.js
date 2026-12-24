// src/features/aiCredits/usePlanAiCredits.js
//
// Creditele AI lunare pe plan, din configurarea din Admin (vezi planAiCredits.js). Un singur răspuns e
// reutilizat 30 s între pagini; fără răspuns se afișează valorile implicite, fără erori pentru furnizor.

import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { PROPOSED_AI_CREDITS } from "../../pages/Vendor/Subscription/subscriptionPlansContent.js";
import { PLAN_ALLOWANCES_URL, normalizePlanAiCredits } from "./planAiCredits.js";

const TTL_MS = 30_000;
let cache = { at: 0, promise: null };

function loadPlanAiCredits() {
  if (!cache.promise || Date.now() - cache.at > TTL_MS) {
    const promise = api(PLAN_ALLOWANCES_URL)
      .then((r) => normalizePlanAiCredits(r, PROPOSED_AI_CREDITS))
      .catch(() => {
        if (cache.promise === promise) cache = { at: 0, promise: null }; // reîncearcă la următoarea pagină
        return { ...PROPOSED_AI_CREDITS };
      });
    cache = { at: Date.now(), promise };
  }
  return cache.promise;
}

export default function usePlanAiCredits() {
  const [credits, setCredits] = useState(PROPOSED_AI_CREDITS);
  useEffect(() => {
    let alive = true;
    loadPlanAiCredits().then((c) => alive && setCredits(c));
    return () => {
      alive = false;
    };
  }, []);
  return credits;
}
