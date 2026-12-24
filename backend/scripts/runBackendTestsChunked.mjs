#!/usr/bin/env node
// backend/scripts/runBackendTestsChunked.mjs
//
// Suita backend pe grupuri mici, pentru calculatoare cu memorie limitată:
//  - grupuri de cel mult 10 fișiere, rulate secvențial (un fișier = un proces `node --test`, fără paralelizare);
//    fiecare proces se termină înainte de următorul, deci memoria se eliberează după fiecare fișier și grup;
//  - fiecare proces rulează cu preload-ul de izolare (src/testing/testIsolation.preload.mjs): fără chei
//    externe, fără bază externă, fără rețea;
//  - memoria disponibilă e verificată înaintea fiecărui grup; dacă e prea puțină, runner-ul așteaptă, apoi se
//    oprește curat (NU oprește alte procese) și se poate relua;
//  - rezultatele fiecărui grup sunt salvate într-un raport temporar; o rulare întreruptă continuă de la
//    ultimul grup finalizat.
//
// Utilizare (din backend/):
//   npm run test:backend                         # pornește sau continuă rularea curentă
//   npm run test:backend -- --fresh              # rulare nouă
//   npm run test:backend -- --max-groups=2       # doar următoarele 2 grupuri, apoi se oprește (reluabil)
//   npm run test:backend -- --summary            # doar raportul cumulat
//   npm run test:backend -- --rerun-groups=6,7   # reface doar grupurile indicate (după o corectură)
// Opțiuni: --group-size=N (max 10), --min-free-mb=N (implicit 450), --file-timeout-s=N (implicit 600),
//          --report-dir=<director> (implicit <temp>/artfest-backend-tests)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const preload = pathToFileURL(path.join(backendDir, "src/testing/testIsolation.preload.mjs")).href;

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.length ? v.join("=") : true];
  })
);
const GROUP_SIZE = Math.min(10, Math.max(1, Number(args["group-size"]) || 10));
const MIN_FREE_MB = Number(args["min-free-mb"]) || 450;
const FILE_TIMEOUT_MS = (Number(args["file-timeout-s"]) || 600) * 1000;
const MAX_GROUPS = args["max-groups"] ? Number(args["max-groups"]) : Infinity;
const REPORT_DIR = path.resolve(String(args["report-dir"] || path.join(os.tmpdir(), "artfest-backend-tests")));
const STATE_FILE = path.join(REPORT_DIR, "state.json");

function discover() {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === "generated") continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.test\.m?js$/.test(ent.name)) out.push(path.relative(backendDir, p).split(path.sep).join("/"));
    }
  };
  for (const root of ["src", "prisma", "scripts"]) if (fs.existsSync(path.join(backendDir, root))) walk(path.join(backendDir, root));
  return out.sort();
}

const readJson = (p, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
};
const writeJson = (p, data) => fs.writeFileSync(p, JSON.stringify(data, null, 2));

function freeMb() {
  return Math.round(os.freemem() / 1024 / 1024);
}

async function waitForMemory() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const free = freeMb();
    if (free >= MIN_FREE_MB) return free;
    console.log(`  memorie disponibilă ${free} MB < ${MIN_FREE_MB} MB: aștept 30 s (${attempt + 1}/10)...`);
    await new Promise((r) => setTimeout(r, 30_000));
  }
  return null;
}

function parseTap(text) {
  const num = (name) => {
    const m = text.match(new RegExp(`^# ${name} (\\d+)`, "m"));
    return m ? Number(m[1]) : 0;
  };
  const lines = text.split(/\r?\n/);
  const skipped = [];
  const failed = [];
  for (const line of lines) {
    let m = line.match(/^\s*ok \d+ - (.*?) # SKIP\s*(.*)$/);
    if (m) skipped.push({ test: m[1].trim(), reason: m[2].trim() || "(fără motiv declarat)" });
    m = line.match(/^(\s+)not ok \d+ - (.*)$/) || line.match(/^not ok \d+ - (?!.*[\\/][^\\/]*\.test\.m?js$)(.*)$/);
    if (m) failed.push((m[2] ?? m[1]).trim());
  }
  return {
    tests: num("tests"),
    pass: num("pass"),
    fail: num("fail"),
    skipped: num("skipped"),
    cancelled: num("cancelled"),
    todo: num("todo"),
    skippedTests: skipped,
    failedTests: [...new Set(failed)],
  };
}

function runFile(file, netlog) {
  const started = Date.now();
  const r = spawnSync(
    process.execPath,
    ["--import", preload, "--experimental-test-module-mocks", "--test", "--test-concurrency=1", file],
    {
      cwd: backendDir,
      env: { ...process.env, ARTFEST_TEST_NETLOG: netlog },
      encoding: "utf8",
      timeout: FILE_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }
  );
  const text = `${r.stdout || ""}\n${r.stderr || ""}`;
  const parsed = parseTap(text);
  const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
  const crashed = !timedOut && r.status !== 0 && parsed.fail === 0 && parsed.cancelled === 0;
  return { file, seconds: Math.round((Date.now() - started) / 1000), exitCode: r.status, timedOut, crashed, ...parsed, text };
}

function summarize(state) {
  const files = state.groups.flatMap((g) => g.results || []);
  const total = { files: files.length, tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0 };
  for (const f of files) for (const k of ["tests", "pass", "fail", "skipped", "cancelled", "todo"]) total[k] += f[k];
  const problems = files.filter((f) => f.fail || f.cancelled || f.timedOut || f.crashed);
  const skipped = files.filter((f) => f.skipped).map((f) => ({ file: f.file, tests: f.skippedTests }));
  let netlog = "";
  try {
    netlog = fs.readFileSync(path.join(REPORT_DIR, "network-blocked.log"), "utf8").trim();
  } catch {}
  return { total, problems, skipped, netlog };
}

function printSummary(state) {
  const { total, problems, skipped, netlog } = summarize(state);
  const done = state.groups.filter((g) => g.status === "done").length;
  console.log(`\n=== Raport cumulat (${done}/${state.groups.length} grupuri, ${total.files}/${state.fileCount} fișiere) ===`);
  console.log(`teste: ${total.tests} | trecute: ${total.pass} | eșuate: ${total.fail} | omise: ${total.skipped} | anulate: ${total.cancelled} | todo: ${total.todo}`);
  if (problems.length) {
    console.log("\nFișiere cu probleme:");
    for (const p of problems) {
      const why = p.timedOut ? "timeout" : p.crashed ? `proces oprit (cod ${p.exitCode})` : `${p.fail} eșuate${p.cancelled ? `, ${p.cancelled} anulate` : ""}`;
      console.log(`  - ${p.file}: ${why}`);
      for (const t of p.failedTests.slice(0, 10)) console.log(`      x ${t}`);
    }
  }
  if (skipped.length) {
    console.log("\nTeste omise:");
    for (const s of skipped) for (const t of s.tests) console.log(`  - ${s.file}: ${t.test} -> ${t.reason}`);
  }
  console.log(`\nConexiuni externe blocate: ${netlog ? `\n${netlog}` : "niciuna"}`);
  console.log(`Raport: ${REPORT_DIR}`);
}

async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  let state = readJson(STATE_FILE, null);

  if (args.summary) {
    if (!state) return console.log("Nu există o rulare salvată.");
    return printSummary(state);
  }

  if (!state || args.fresh) {
    const files = discover();
    const groups = [];
    for (let i = 0; i < files.length; i += GROUP_SIZE) groups.push({ index: groups.length + 1, files: files.slice(i, i + GROUP_SIZE), status: "pending" });
    for (const f of fs.readdirSync(REPORT_DIR)) if (/^group-\d+/.test(f) || f === "network-blocked.log") fs.rmSync(path.join(REPORT_DIR, f), { recursive: true, force: true });
    state = { startedAt: new Date().toISOString(), fileCount: files.length, groupSize: GROUP_SIZE, groups };
    writeJson(STATE_FILE, state);
    console.log(`Rulare nouă: ${files.length} fișiere în ${groups.length} grupuri de max. ${GROUP_SIZE}.`);
  } else {
    if (args["rerun-groups"]) {
      const wanted = new Set(String(args["rerun-groups"]).split(",").map((n) => Number(n.trim())));
      for (const g of state.groups) if (wanted.has(g.index)) Object.assign(g, { status: "pending", results: undefined });
      writeJson(STATE_FILE, state);
    }
    const done = state.groups.filter((g) => g.status === "done").length;
    console.log(`Continui rularea din ${state.startedAt}: ${done}/${state.groups.length} grupuri deja finalizate.`);
  }

  let ran = 0;
  for (const group of state.groups) {
    if (group.status === "done") continue;
    if (ran >= MAX_GROUPS) {
      console.log(`\nOprit după ${ran} grupuri (--max-groups). Continuă cu aceeași comandă.`);
      break;
    }
    const free = await waitForMemory();
    if (free == null) {
      console.log(`\nMemorie insuficientă (< ${MIN_FREE_MB} MB) înaintea grupului ${group.index}. Rularea e salvată; reia mai târziu.`);
      break;
    }
    console.log(`\nGrupul ${group.index}/${state.groups.length} (${group.files.length} fișiere, memorie disponibilă ${free} MB)`);
    const groupDir = path.join(REPORT_DIR, `group-${String(group.index).padStart(3, "0")}`);
    fs.mkdirSync(groupDir, { recursive: true });
    const results = [];
    for (const file of group.files) {
      const r = runFile(file, path.join(REPORT_DIR, "network-blocked.log"));
      const { text, ...result } = r;
      results.push(result);
      if (r.fail || r.cancelled || r.timedOut || r.crashed) {
        fs.writeFileSync(path.join(groupDir, `${file.replace(/[\\/]/g, "__")}.log`), text.slice(-400_000));
      }
      const flag = r.timedOut ? "TIMEOUT" : r.crashed ? "OPRIT" : r.fail ? "EȘEC" : "ok";
      console.log(`  ${flag.padEnd(7)} ${file}  (${r.pass} trecute, ${r.fail} eșuate, ${r.skipped} omise, ${r.seconds}s)`);
    }
    group.results = results;
    group.status = "done";
    group.finishedAt = new Date().toISOString();
    group.freeMbBefore = free;
    writeJson(path.join(groupDir, "results.json"), results);
    writeJson(STATE_FILE, state);
    ran++;
  }

  printSummary(state);
  const { total } = summarize(state);
  const finished = state.groups.every((g) => g.status === "done");
  process.exitCode = finished ? (total.fail || summarize(state).problems.length ? 1 : 0) : 2;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
