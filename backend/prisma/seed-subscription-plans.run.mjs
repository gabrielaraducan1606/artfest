// prisma/seed-subscription-plans.run.mjs
//
// Rulează DOAR seed-ul abonamentelor (nu și seed.mjs).
//   npm run seed:subscription-plans                                -> simulare, fără scrieri
//   npm run seed:subscription-plans -- --apply --endpoint=ep-xxx   -> scrie
//   ... --extend-basic  -> și prelungirea abonamentelor Basic care expiră sub un an
//
// --endpoint trebuie să fie endpointul Neon din DATABASE_URL, scris explicit, ca
// seed-ul să nu ajungă din greșeală în altă bază.

import "dotenv/config";
import { pathToFileURL } from "node:url";

export function endpointOf(url) {
  return new URL(url).hostname.split(".")[0].replace(/-pooler$/, "");
}

export function assertTarget({ databaseUrl, directUrl, endpoint }) {
  const actual = endpointOf(databaseUrl);
  if (directUrl && endpointOf(directUrl) !== actual) {
    throw new Error("DATABASE_URL și DIRECT_URL indică baze diferite. Nu s-a scris nimic.");
  }
  if (endpoint !== actual) {
    throw new Error(`--endpoint nu corespunde bazei configurate (${actual}). Nu s-a scris nimic.`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const endpoint = args.find((arg) => arg.startsWith("--endpoint="))?.slice("--endpoint=".length);
  const { DATABASE_URL: databaseUrl, DIRECT_URL: directUrl } = process.env;

  console.log(`Baza: ${endpointOf(databaseUrl)} | ${apply ? "SCRIERE" : "simulare"}`);
  if (apply) assertTarget({ databaseUrl, directUrl, endpoint });

  const { PrismaClient } = await import("@prisma/client");
  const { seedSubscriptionPlans, extendBasicSubscriptions } = await import("./seed-subscription-plans.mjs");
  const prisma = new PrismaClient();
  try {
    await seedSubscriptionPlans(prisma, { dryRun: !apply });
    const extend = apply && args.includes("--extend-basic");
    const count = await extendBasicSubscriptions(prisma, { dryRun: !extend });
    console.log(`Abonamente Basic active care expiră sub un an: ${count}${extend ? " (prelungite)" : " (nemodificate)"}`);
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("Seed abonamente eșuat:", error.message);
    process.exitCode = 1;
  });
}
