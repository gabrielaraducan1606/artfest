// Rulare: node --test src/features/creators/collabs/collabLogic.test.js
import test from "node:test";
import assert from "node:assert/strict";

import { COLLAB_PATHS, issueCategoriesFor, listQuery, newRequestKey, nextStepText, publishDateBounds, statusView, validateIssue, validateProof, validateProposal } from "./collabLogic.js";

const NOW = new Date(2026, 11, 7, 10, 0, 0);

test("statusuri în română + ton", () => {
  assert.deepEqual(statusView("CONTENT_SUBMITTED"), { label: "Promovare trimisă", tone: "warning" });
  assert.equal(statusView("COMPLETED").tone, "success");
  assert.equal(statusView("X").label, "X");
});

test("ce urmează: diferit pentru vânzător și influencer; clarificările au prioritate", () => {
  assert.match(nextStepText({ status: "PENDING" }, "VENDOR"), /Așteaptă răspunsul/);
  assert.match(nextStepText({ status: "PENDING" }, "INFLUENCER"), /cere clarificări/);
  assert.match(nextStepText({ status: "ACCEPTED" }, "VENDOR"), /Transportul este suportat de tine/);
  assert.match(nextStepText({ status: "PENDING", awaitingMe: true }, "VENDOR"), /întrebare/);
  assert.match(nextStepText({ status: "COMPLETED", awaitingMe: true }, "VENDOR"), /încheiat/);
});

test("cheia de idempotență: unică, doar caractere permise de server", () => {
  const a = newRequestKey();
  const b = newRequestKey();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{8,64}$/);
});

test("validarea formularului: aceleași reguli ca serverul", () => {
  const { min, max } = publishDateBounds({}, NOW);
  assert.deepEqual([min, max], ["2026-12-08", "2027-06-05"]);
  const ok = { productIds: ["p1"], formats: ["POST"], brief: "x".repeat(30), publishBy: min };
  assert.deepEqual(validateProposal(ok, {}, NOW), {});
  const bad = validateProposal({ productIds: [], formats: ["OTHER"], otherFormat: " ", brief: "scurt", publishBy: "2026-12-07" }, {}, NOW);
  assert.deepEqual(Object.keys(bad).sort(), ["brief", "otherFormat", "productIds", "publishBy"]);
  assert.ok(validateProposal({ ...ok, productIds: Array(11).fill("p") }, { productsMax: 10 }, NOW).productIds);
  assert.ok(validateProposal({ ...ok, publishBy: "2027-12-31" }, {}, NOW).publishBy);
});

test("dovada: link https + platformă", () => {
  assert.deepEqual(validateProof({ contentUrl: "https://www.tiktok.com/@a/video/1", contentPlatform: "TIKTOK" }), {});
  assert.ok(validateProof({ contentUrl: "http://x.ro", contentPlatform: "TIKTOK" }).contentUrl);
  assert.ok(validateProof({ contentUrl: "https://x.ro/a" }).contentPlatform);
});

test("rute + query", () => {
  assert.equal(COLLAB_PATHS.propose("ana maria"), "/vendor/influenceri/ana%20maria/colaborare");
  assert.equal(COLLAB_PATHS.influencer("c1"), "/influencer/creatori/colaborari/c1");
  assert.equal(listQuery({ status: "open", page: 2, pageSize: 10 }), "status=open&page=2&pageSize=10");
});

test("probleme raportate: categorii pe rol + validare locală", () => {
  assert.deepEqual(issueCategoriesFor("INFLUENCER").map((c) => c.value), ["PRODUCTS_NOT_SENT", "NO_RESPONSE", "INAPPROPRIATE_BEHAVIOR", "OTHER"]);
  assert.deepEqual(issueCategoriesFor("VENDOR").map((c) => c.value), ["CONTENT_NOT_PUBLISHED", "CONTENT_NOT_AS_AGREED", "NO_RESPONSE", "INAPPROPRIATE_BEHAVIOR", "OTHER"]);
  assert.deepEqual(Object.keys(validateIssue({ category: "CONTENT_NOT_PUBLISHED", description: "scurt" }, "INFLUENCER")).sort(), ["category", "description"]);
  assert.deepEqual(validateIssue({ category: "NO_RESPONSE", description: "Nu mai răspunde de o săptămână." }, "VENDOR"), {});
  assert.equal(listQuery({ issues: "open", pageSize: 20 }), "issues=open&pageSize=20");
});
