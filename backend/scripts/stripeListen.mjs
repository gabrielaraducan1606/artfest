// Pornește Stripe CLI pentru webhookurile locale, într-o singură comandă:  npm run stripe:listen
//
// - rulează DOAR în mediul local DEV verificat (src/config/localStripeTest.js): cheie sk_test_, NODE_ENV=development,
//   APP_URL pe localhost, nu pe Render / Vercel;
// - cheia vine din backend/.env și ajunge la Stripe CLI prin variabila STRIPE_API_KEY (nu apare în linia de comandă);
//   nu e nevoie de `stripe login`;
// - secretul de semnare al CLI se salvează în backend/.env.stripe-cli (ignorat de git); backendul îl acceptă
//   automat, doar local, fără modificări în .env și fără repornire;
// - redirecționează evenimentele spre http://localhost:<PORT>/api/stripe/webhook.

import "dotenv/config";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { STRIPE_CLI_SECRET_FILE, isVerifiedLocalStripeTest, localStripeTestProblems } from "../src/config/localStripeTest.js";

if (!isVerifiedLocalStripeTest()) {
  console.error("Oprit: Stripe CLI pornește doar într-un mediu local DEV verificat.");
  for (const p of localStripeTestProblems()) console.error(`  - ${p}`);
  process.exit(1);
}

const env = { ...process.env, STRIPE_API_KEY: process.env.STRIPE_SECRET_KEY };
const port = Number(process.env.PORT) || 5000;
const forwardTo = `http://localhost:${port}/api/stripe/webhook`;
const shell = process.platform === "win32";

const version = spawnSync("stripe", ["--version"], { env, shell, encoding: "utf8" });
if (version.status !== 0) {
  console.error("Stripe CLI nu este instalat. Instalează-l: https://docs.stripe.com/stripe-cli (Windows: scoop install stripe).");
  process.exit(1);
}

const printed = spawnSync("stripe", ["listen", "--print-secret"], { env, shell, encoding: "utf8" });
const secret = /whsec_[A-Za-z0-9]+/.exec(`${printed.stdout}`)?.[0];
if (!secret) {
  console.error("Nu am putut obține secretul webhook de la Stripe CLI. Verifică STRIPE_SECRET_KEY (cheie de test validă).");
  console.error(String(printed.stderr || printed.stdout || "").replace(/(sk|rk)_test_[A-Za-z0-9*]+/g, "$1_test_<ascuns>").slice(0, 400));
  process.exit(1);
}
fs.writeFileSync(STRIPE_CLI_SECRET_FILE, `# scris de npm run stripe:listen; local, ignorat de git\nSTRIPE_CLI_WEBHOOK_SECRET=${secret}\n`, { mode: 0o600 });

console.log(`Stripe TEST -> ${forwardTo}`);
console.log(`Secretul webhook local a fost salvat în ${STRIPE_CLI_SECRET_FILE} (${secret.slice(0, 10)}…). Backendul îl acceptă automat.`);
console.log("Lasă această fereastră deschisă cât testezi plățile. Oprire: Ctrl+C.\n");

const child = spawn("stripe", ["listen", "--forward-to", forwardTo], { env, shell, stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
process.on("SIGINT", () => child.kill("SIGINT"));
