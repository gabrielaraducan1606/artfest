// Raportul DOAR-CITIRE al comenzilor existente: clasificare fără atribuiri inventate.
//   node --test scripts/salesChannelHistoricalReport.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyHistoricalOrder } from "./salesChannelHistoricalReport.mjs";

test("marketplace confirmat doar cu client sau comandă fără cont; restul rămâne neclasificat", () => {
  assert.deepEqual(classifyHistoricalOrder({ id: "1", userId: "u1", isGuestOrder: false }), { kind: "marketplace_confirmed", channel: "MARKETPLACE" });
  assert.deepEqual(classifyHistoricalOrder({ id: "2", userId: null, isGuestOrder: true }), { kind: "marketplace_confirmed", channel: "MARKETPLACE" });
  assert.deepEqual(classifyHistoricalOrder({ id: "3", userId: null, isGuestOrder: false }), { kind: "unclassified", reason: "no_customer_no_guest" });
  const manual = new Set(["4", "5"]);
  assert.deepEqual(classifyHistoricalOrder({ id: "4", userId: null, isGuestOrder: false }, { manualSnapshotOrderIds: manual }), { kind: "unclassified", reason: "manual_snapshot" });
  assert.deepEqual(classifyHistoricalOrder({ id: "5", userId: "u1" }, { manualSnapshotOrderIds: manual }), { kind: "unclassified", reason: "contradictory" });
  assert.deepEqual(classifyHistoricalOrder({ id: "6", salesChannel: "MARKETPLACE", userId: null }), { kind: "already_set", channel: "MARKETPLACE" });
});

test("scriptul nu conține nicio scriere în baza de date", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./salesChannelHistoricalReport.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\.(update|updateMany|create|createMany|upsert|delete|deleteMany)\(|\$executeRaw/);
});
