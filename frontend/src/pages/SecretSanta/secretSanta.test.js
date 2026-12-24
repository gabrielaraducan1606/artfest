// Rulare: node --test src/pages/SecretSanta/secretSanta.test.js
//
// Ce vede fiecare vizitator pe /secret-santa și precompletarea formularului.

import { test } from "node:test";
import assert from "node:assert/strict";

import { SS_RULES, initialForm, pageMode, participantsLabel } from "./secretSanta.js";

const OPEN = { title: "Secret Santa", registrationOpen: true, drawn: false };
const DRAWN = { title: "Secret Santa", registrationOpen: false, drawn: true };
const VENDOR = { role: "VENDOR" };

test("vizitatori: fără ediție, neautentificat, client", () => {
  assert.equal(pageMode({ edition: null, now: Date.parse("2026-12-01T00:00:00Z") }), "no_edition");
  assert.equal(pageMode({ edition: null, now: Date.parse("2026-11-14T12:00:00Z") }), "not_yet_open");
  assert.equal(pageMode({ edition: OPEN, me: null }), "login");
  assert.equal(pageMode({ edition: DRAWN, me: null }), "missed");
  assert.equal(pageMode({ edition: OPEN, me: { role: "USER" } }), "not_vendor");
});

test("vânzător: neeligibil, formular, înscris, închis", () => {
  assert.equal(pageMode({ edition: OPEN, me: VENDOR, vendorState: null }), "loading");
  assert.equal(pageMode({ edition: OPEN, me: VENDOR, vendorState: { edition: OPEN, eligible: false } }), "not_eligible");
  assert.equal(pageMode({ edition: OPEN, me: VENDOR, vendorState: { edition: OPEN, eligible: true } }), "form");
  assert.equal(
    pageMode({ edition: OPEN, me: VENDOR, vendorState: { edition: OPEN, eligible: true, registration: {} } }),
    "registered"
  );
  const closed = { ...OPEN, registrationOpen: false };
  assert.equal(pageMode({ edition: closed, me: VENDOR, vendorState: { edition: closed, eligible: true } }), "closed");
});

test("după extragere: participantul vede Secret Santa-ul lui, ceilalți nu", () => {
  assert.equal(pageMode({ edition: DRAWN, me: VENDOR, vendorState: { edition: DRAWN, eligible: true, registration: {} } }), "my_santa");
  assert.equal(pageMode({ edition: DRAWN, me: VENDOR, vendorState: { edition: DRAWN, eligible: true } }), "missed");
});

test("formularul se precompletează din cont sau din înscrierea existentă", () => {
  const fresh = initialForm({ stores: [{ id: "s1", name: "A" }], defaults: { email: "a@test.ro", phone: "07" } });
  assert.equal(fresh.storeId, "s1");
  assert.equal(fresh.email, "a@test.ro");
  assert.equal(fresh.dataNotice, false);

  const edit = initialForm({
    stores: [{ id: "s1", name: "A" }, { id: "s2", name: "B" }],
    registration: { storeName: "B", recipientName: "Ana", email: "x@test.ro", city: "Buzău" },
  });
  assert.equal(edit.storeId, "s2");
  assert.equal(edit.recipientName, "Ana");
  assert.equal(edit.dataNotice, false); // confirmarea se reface la fiecare salvare
});

test("cinci reguli și etichete corecte", () => {
  assert.equal(SS_RULES.length, 5);
  assert.equal(participantsLabel(1), "1 vânzător înscris");
  assert.equal(participantsLabel(5), "5 vânzători înscriși");
  assert.equal(participantsLabel(20), "20 de vânzători înscriși");
  assert.equal(participantsLabel(105), "105 vânzători înscriși");
});

test("ediție publicată cu înscrieri programate -> „Înscrierile încep pe …”", async () => {
  const { withEdition } = await import("./secretSanta.js");
  const scheduled = { status: "OPEN", registrationOpen: false, registrationOpensAt: "2026-11-16T22:00:00.000Z" };
  const before = Date.parse("2026-11-15T10:00:00Z");
  assert.equal(pageMode({ edition: scheduled, me: null, now: before }), "not_yet_open");
  assert.equal(pageMode({ edition: scheduled, me: VENDOR, vendorState: null, now: before }), "not_yet_open");
  assert.equal(withEdition("/api/x", "TEST_A"), "/api/x?edition=TEST_A");
  assert.equal(withEdition("/api/x", null), "/api/x");
});

test("butonul „Testează înscrierea”: doar ADMIN și doar înainte de 17 noiembrie 2026", async () => {
  const { adminTestAvailable } = await import("./secretSanta.js");
  const before = Date.parse("2026-11-16T21:59:00Z");
  const after = Date.parse("2026-11-16T22:00:00Z"); // 17 nov 00:00 ora României
  assert.equal(adminTestAvailable({ role: "ADMIN" }, before), true);
  assert.equal(adminTestAvailable({ role: "ADMIN" }, after), false);
  assert.equal(adminTestAvailable({ role: "VENDOR" }, before), false);
  assert.equal(adminTestAvailable(null, before), false);
});

test("Admin, invitația prin email: butonul de trimitere e activ doar când se poate trimite efectiv", async () => {
  const { inviteSendDisabledReason } = await import("./secretSanta.js");
  const ok = { canSend: true, unsubscribeAvailable: true, willSend: 12, run: { running: false } };
  assert.equal(inviteSendDisabledReason(ok), null);
  assert.match(inviteSendDisabledReason(null), /Se încarcă/);
  assert.match(inviteSendDisabledReason({ ...ok, run: { running: true } }), /în curs/);
  assert.equal(inviteSendDisabledReason({ ...ok, canSend: false, blockReason: "Înscrierile ediției curente nu sunt deschise." }), "Înscrierile ediției curente nu sunt deschise.");
  assert.match(inviteSendDisabledReason({ ...ok, unsubscribeAvailable: false }), /dezabonare/);
  assert.match(inviteSendDisabledReason({ ...ok, willSend: 0 }), /Nu există destinatari noi/);
});

test("Admin, extragerea: butonul nu dispare fără explicație", async () => {
  const { drawAvailability } = await import("./secretSanta.js");
  const now = Date.parse("2026-12-05T12:00:00Z");
  // situația din producție la 5 dec 2026: OPEN, fără dată de închidere, 13 înscrieri
  const open = drawAvailability({ edition: { status: "OPEN", registrationClosesAt: null }, participantCount: 13, now });
  assert.equal(open.canDraw, false);
  assert.equal(open.showButton, true);
  assert.match(open.reason, /încă deschise/);
  assert.match(open.reason, /Nu există o dată de închidere/);
  assert.match(open.reason, /Închide înscrierile/);

  const draft = drawAvailability({ edition: { status: "DRAFT" }, participantCount: 0, now });
  assert.equal(draft.canDraw, false);
  assert.match(draft.reason, /ciornă/);

  assert.deepEqual(drawAvailability({ edition: { status: "CLOSED" }, participantCount: 13, now }), { canDraw: true, showButton: true, reason: null });
  assert.equal(drawAvailability({ edition: { status: "CLOSED" }, participantCount: 2, now }).canDraw, true);
  assert.match(drawAvailability({ edition: null }).reason, /Se încarcă/);
});

test("Admin, extragerea: termenul de înscriere în ora României (trecut / viitor)", async () => {
  const { drawAvailability } = await import("./secretSanta.js");
  const closesAt = "2026-12-04T22:00:00.000Z"; // 5 decembrie 2026, 00:00 ora României (UTC+2)
  const before = drawAvailability({ edition: { status: "OPEN", registrationClosesAt: closesAt }, now: Date.parse("2026-12-04T21:59:00Z") });
  assert.match(before.reason, /Termenul de înscriere este 5 decembrie 2026/);
  assert.match(before.reason, /00:00/);
  const after = drawAvailability({ edition: { status: "OPEN", registrationClosesAt: closesAt }, now: Date.parse("2026-12-04T22:00:00Z") });
  assert.match(after.reason, /a trecut, dar statusul nu se schimbă automat/);
  assert.match(after.reason, /5 decembrie 2026/);
  assert.equal(after.canDraw, false);
});

test("Admin, extragerea: participanți insuficienți și extragere deja efectuată", async () => {
  const { drawAvailability } = await import("./secretSanta.js");
  for (const n of [0, 1]) {
    const r = drawAvailability({ edition: { status: "CLOSED" }, participantCount: n });
    assert.equal(r.canDraw, false);
    assert.equal(r.showButton, true);
    assert.ok(r.reason.includes(`cel puțin 2 participanți (acum: ${n})`), r.reason);
  }
  const drawn = drawAvailability({ edition: { status: "DRAWN", drawnAt: "2026-12-05T10:30:00Z" }, participantCount: 13 });
  assert.equal(drawn.canDraw, false);
  assert.equal(drawn.showButton, false);
  assert.match(drawn.reason, /deja realizată pe 5 decembrie 2026/);
  assert.match(drawn.reason, /12:30/); // 10:30 UTC = 12:30 ora României
  assert.match(drawn.reason, /nu poate fi repetată/);
});

test("Admin: ediția selectată implicit e cea oficială, nu cea de test", async () => {
  const { defaultAdminEditionId } = await import("./secretSanta.js");
  // ordinea API: createdAt desc; ediția de test (formularul de probă) poate fi mai nouă
  const list = [
    { id: "t1", key: "TEST_SECRET_SANTA_FORM" },
    { id: "o1", key: "SECRET_SANTA_2026" },
  ];
  assert.equal(defaultAdminEditionId(list), "o1");
  assert.equal(defaultAdminEditionId([{ id: "t1", key: "TEST_X" }]), "t1");
  assert.equal(defaultAdminEditionId([]), "");
  assert.equal(defaultAdminEditionId(null), "");
});
