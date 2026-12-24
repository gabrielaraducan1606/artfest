// scripts/commissionPolicyActivation.mjs
//
// Data de intrare în vigoare a politicii de comision unice (Basic 5%, Pro 0%, Business 0% -
// config/commissionPolicy.js). Fără variabile în .env: data se salvează pe planul Basic
// (SubscriptionPlan "basic", meta.commissionPolicy) și o citesc checkout-ul și interfața.
//
//   node scripts/commissionPolicyActivation.mjs                                   -> starea actuală
//   node scripts/commissionPolicyActivation.mjs --from=2027-01-01T00:00:00+02:00  -> simulare
//   node scripts/commissionPolicyActivation.mjs --from=now --apply --endpoint=ep-xxx   -> scrie (DEV)
//   node scripts/commissionPolicyActivation.mjs --clear --apply --endpoint=ep-xxx      -> anulează
//   ... --version=2027-02-channel   -> politica pe canal (implicit: 2027-01-flat, ca până acum)
//   ... --version=2027-03-final     -> politica finală: Basic 5% marketplace, Pro/Business 0% peste tot, manual 0%
//
// O politică deja în vigoare (ex. 2027-01-flat pe DEV) rămâne aplicabilă până la data celei noi
// (meta.commissionPolicy.previous): programarea nu readuce între timp politica veche.
//
// --endpoint = endpointul Neon din DATABASE_URL, scris explicit (aceeași protecție ca seed-ul).
// NU se rulează pe producție fără aprobarea condițiilor comerciale și a termenilor.
//
// Efect: DOAR comenzile plasate de la data respectivă. Comenzile plasate își păstrează comisionul fixat
// la plasare (ShipmentCommissionSnapshot); facturile, deconturile și soldurile nu sunt atinse.
// O dată din trecut e refuzată (ar sugera o aplicare retroactivă); „now” = din acest moment.

import "dotenv/config";
import { pathToFileURL } from "node:url";
import { COMMISSION_POLICIES, FLAT_COMMISSION_POLICY_VERSION } from "../src/config/commissionPolicy.js";
import { commissionPolicyActivation, publicCommissionPolicy, resolveCommissionPolicy } from "../src/services/commissionPolicy.js";
import { assertTarget } from "../prisma/seed-subscription-plans.run.mjs";

/**
 * Noua valoare a meta-ului planului Basic (pur, fără DB).
 * @returns {{ meta, change: "set"|"clear"|"none", activation }}
 */
export function planActivationChange({
  basicPlan,
  from = null,
  clear = false,
  force = false,
  now = new Date(),
  version = FLAT_COMMISSION_POLICY_VERSION,
}) {
  if (!basicPlan) throw new Error("Planul Basic lipsește din baza de date. Rulează întâi seed-ul abonamentelor.");
  const meta = { ...(basicPlan.meta || {}) };
  const current = commissionPolicyActivation(basicPlan);

  if (clear) {
    if (!meta.commissionPolicy) return { meta, change: "none", activation: null };
    if (current && current.effectiveFrom <= now && !force) {
      throw new Error(
        "Politica nouă e deja în vigoare. Anularea schimbă comisionul comenzilor VIITOARE (cele plasate rămân neschimbate); confirmă cu --force."
      );
    }
    // anularea unei programări păstrează politica deja în vigoare (previous), nu revine la cea veche
    if (current?.previous && current.effectiveFrom > now) {
      meta.commissionPolicy = {
        version: current.previous.version,
        effectiveFrom: current.previous.effectiveFrom.toISOString(),
        setAt: new Date(now).toISOString(),
      };
      return { meta, change: "clear", activation: current.previous };
    }
    delete meta.commissionPolicy;
    return { meta, change: "clear", activation: null };
  }

  if (!from) return { meta, change: "none", activation: current };

  const effectiveFrom = from === "now" ? new Date(now) : new Date(from);
  if (Number.isNaN(effectiveFrom.getTime())) throw new Error(`Data nu e validă: ${from}`);
  if (from !== "now" && effectiveFrom.getTime() < now.getTime() - 60_000) {
    throw new Error("Data de intrare în vigoare nu poate fi în trecut. Folosește --from=now sau o dată viitoare.");
  }

  if (!COMMISSION_POLICIES[version]?.flat) throw new Error(`Versiune de politică necunoscută: ${version}`);

  // politica deja în vigoare rămâne până la data celei noi (un singur nivel; cea mai veche cade)
  const inForce =
    current && current.effectiveFrom <= now
      ? current
      : current?.previous && current.previous.effectiveFrom <= now
        ? current.previous
        : null;
  if (inForce && inForce.version === version) {
    throw new Error(`Politica ${version} e deja în vigoare.`);
  }
  meta.commissionPolicy = {
    version,
    effectiveFrom: effectiveFrom.toISOString(),
    setAt: new Date(now).toISOString(),
    ...(inForce && effectiveFrom > inForce.effectiveFrom
      ? { previous: { version: inForce.version, effectiveFrom: inForce.effectiveFrom.toISOString() } }
      : {}),
  };
  return { meta, change: "set", activation: { version, effectiveFrom } };
}

// procentele afișate vin din configurația politicii (nu din text scris de mână)
const pctText = (bps) => `${bps / 100}%`;
const ratesText = (r) => `Basic ${pctText(r.basic)}, Pro ${pctText(r.pro)}, Business ${pctText(r.business)}`;
export function channelRatesText(version) {
  const r = COMMISSION_POLICIES[version].rates;
  // Basic nu are domeniu propriu: procentul lui tehnic nu se afișează
  const own = `Pro ${pctText(r.OWN_STORE.pro)}, Business ${pctText(r.OWN_STORE.business)} (Basic: indisponibil)`;
  return `marketplace: ${ratesText(r.MARKETPLACE)}; domeniul propriu: ${own}; comenzi manuale: ${ratesText(r.VENDOR_MANUAL)}`;
}

function describe(basicPlan, now) {
  const policy = publicCommissionPolicy(resolveCommissionPolicy(basicPlan, now));
  const next = policy.scheduled ? `; programată: ${policy.scheduled.version} din ${policy.scheduled.effectiveFrom}` : "";
  if (policy.byChannel) return `în vigoare: ${policy.version} (${channelRatesText(policy.version)}) din ${policy.effectiveFrom}${next}`;
  if (policy.flat) return `în vigoare: ${policy.version} (Basic 5%, Pro 0%, Business 0%) din ${policy.effectiveFrom}${next}`;
  if (policy.scheduled) return `în vigoare: politica actuală; programată: ${policy.scheduled.version} din ${policy.scheduled.effectiveFrom}`;
  return "în vigoare: politica actuală (după proveniența comenzii); nicio activare programată";
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) || null;
  const apply = args.includes("--apply");
  const clear = args.includes("--clear");
  const force = args.includes("--force");
  const from = arg("from");
  const version = arg("version") || FLAT_COMMISSION_POLICY_VERSION;

  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  try {
    const now = new Date();
    const basicPlan = await prisma.subscriptionPlan.findUnique({ where: { code: "basic" } });
    console.log(`Acum - ${describe(basicPlan, now)}`);

    const { meta, change } = planActivationChange({ basicPlan, from, clear, force, now, version });
    if (change === "none") return console.log("Nimic de schimbat.");

    const after = { ...basicPlan, meta };
    console.log(`${apply ? "" : "[simulare] "}După - ${describe(after, now)}`);
    if (!apply) return console.log("Simulare: nu s-a scris nimic. Adaugă --apply --endpoint=<endpoint> pentru a salva.");

    assertTarget({ databaseUrl: process.env.DATABASE_URL, directUrl: process.env.DIRECT_URL, endpoint: arg("endpoint") });
    await prisma.subscriptionPlan.update({ where: { id: basicPlan.id }, data: { meta } });
    console.log("Salvat. Interfața și checkout-ul o preiau la următoarea cerere.");
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
