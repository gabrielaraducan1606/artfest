// backend/src/testing/testIsolation.preload.mjs
//
// Preload DOAR pentru procesele de test (vezi src/testing/testIsolation.js):
//   node --import ./src/testing/testIsolation.preload.mjs --experimental-test-module-mocks --test <fișier>
// Folosit automat de `npm run test:backend` (runner pe grupuri) și `npm run test:backend:file -- <fișier>`.
//
// 1) golește cheile externe și izolează baza de date ÎNAINTE de orice import (.env nu le mai poate încărca);
// 2) blochează rețeaua externă: socket-uri, fetch și interogări DNS (doar localhost; Stripe doar cu
//    ARTFEST_TEST_STRIPE=1 și cheie TEST). Orice încercare e refuzată și, opțional, jurnalizată
//    (ARTFEST_TEST_NETLOG=<fișier>).

import fs from "node:fs";
import net from "node:net";
import dns from "node:dns";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyTestIsolation, isNetworkHostAllowed, readDotenvValue } from "./testIsolation.js";

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const readDotenv = (key) => {
  try {
    return readDotenvValue(fs.readFileSync(path.join(backendDir, ".env"), "utf8"), key);
  } catch {
    return undefined;
  }
};

const policy = applyTestIsolation(process.env, { readDotenv });

const NETLOG = process.env.ARTFEST_TEST_NETLOG || "";
function refuse(host, via) {
  if (NETLOG) {
    try {
      fs.appendFileSync(NETLOG, `${new Date().toISOString()} | ${process.argv.slice(-1)[0]} | ${via} | ${host}\n`);
    } catch {}
  }
  return new Error(`[test-isolation] conexiune externă blocată în test (${via}: ${host})`);
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  const first = args[0];
  const opts = Array.isArray(first) ? first[0] : first;
  const target =
    opts && typeof opts === "object"
      ? { host: opts.host, path: opts.path }
      : { host: typeof args[1] === "string" ? args[1] : undefined, path: typeof first === "string" && Number.isNaN(Number(first)) ? first : undefined };
  if (!target.path && !isNetworkHostAllowed(target.host || "localhost", policy)) {
    const error = refuse(target.host, "socket");
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return originalConnect.apply(this, args);
};

if (typeof globalThis.fetch === "function") {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async function fetch(input, init) {
    let host = null;
    try {
      host = new URL(typeof input === "string" || input instanceof URL ? String(input) : input?.url).hostname;
    } catch {}
    if (host && !isNetworkHostAllowed(host, policy)) throw new TypeError(refuse(host, "fetch").message);
    return originalFetch(input, init);
  };
}

// interogări DNS către servere externe (ex. verificarea domeniilor): refuzate; lookup pentru localhost rămâne
const dnsBlocked = (name) => {
  const fn = (...args) => {
    const cb = args.find((a) => typeof a === "function");
    const error = Object.assign(refuse(args[0], `dns.${name}`), { code: "ETESTISOLATION" });
    if (cb) process.nextTick(() => cb(error));
    else throw error;
  };
  return fn;
};
const promiseBlocked = (name) => async (host) => {
  throw Object.assign(refuse(host, `dns.promises.${name}`), { code: "ETESTISOLATION" });
};
for (const name of ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveNs", "resolveTxt", "resolveSrv", "resolveCaa", "resolveSoa", "resolvePtr", "resolveNaptr", "reverse"]) {
  if (typeof dns[name] === "function") dns[name] = dnsBlocked(name);
  if (typeof dns.promises?.[name] === "function") dns.promises[name] = promiseBlocked(name);
  if (dns.Resolver?.prototype?.[name]) dns.Resolver.prototype[name] = dnsBlocked(name);
  if (dns.promises?.Resolver?.prototype?.[name]) dns.promises.Resolver.prototype[name] = promiseBlocked(name);
}
