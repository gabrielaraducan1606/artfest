// backend/src/config/storeBuilder.js
//
// Pornirea Store Builder (magazinul independent al vânzătorului).
//
//   STORE_BUILDER_ENABLED=true          configurare + previzualizare (orice plan, inclusiv Basic)
//   STORE_BUILDER_PUBLISH_ENABLED       publicare; cere în plus dreptul din plan
//                                       (services/storeBuilder/publishRight.js = regula unică)
//     - "true"            pornită (producție: doar cu dreptul ownStorefront din plan, ca până acum);
//     - orice altă valoare („false”, „0”, „off”…) = OPRITĂ explicit, peste tot, inclusiv local;
//     - nesetată          OPRITĂ, cu excepția mediului local / de test autorizat
//                         (config/localTestEnvironment.js: fără server publicat, bază DEV / localhost),
//                         unde publicarea de test e pornită implicit.
//
// Necesită migrația 20261208180000_independent_store. Perechea din frontend: VITE_STORE_BUILDER_ENABLED.

import { isLocalTestEnvironment } from "./localTestEnvironment.js";

/** "on" | "off" | "unset" */
export function publishSetting(env = process.env) {
  const raw = String(env.STORE_BUILDER_PUBLISH_ENABLED ?? "").trim().toLowerCase();
  if (!raw) return "unset";
  return raw === "true" ? "on" : "off";
}

export function storeBuilderConfig(env = process.env) {
  const enabled = env.STORE_BUILDER_ENABLED === "true";
  const setting = publishSetting(env);
  const localTest = isLocalTestEnvironment(env);
  const publishEnabled = enabled && (setting === "on" || (setting === "unset" && localTest));
  return { enabled, publishEnabled, publishSetting: setting, localTest };
}
