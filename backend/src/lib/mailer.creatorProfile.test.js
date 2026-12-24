// Emailurile Artfest Creators: statusul profilului (sendCreatorProfileStatusEmail) și
// evenimentele colaborărilor (sendCreatorCollaborationEmail, etapa 2a):
// conținut real pentru fiecare status, escapat, link spre contul influencerului,
// EmailLog cu template dedicat, fără headere de marketing. Transport simulat.
//
// Rulare: node --experimental-test-module-mocks --test src/lib/mailer.creatorProfile.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5";
process.env.MAIL_PROVIDER = "smtp";
process.env.SMTP_HOST = "smtp.test";
process.env.SMTP_USER_NOREPLY = "no-reply@artfest.test";
process.env.SMTP_PASS_NOREPLY = "secret";
process.env.APP_URL = "https://app.test";
delete process.env.RESEND_API_KEY;

import { test, mock } from "node:test";
import assert from "node:assert/strict";

import { createFakePrisma } from "../testkit/fakePrisma.js";

const fake = createFakePrisma();
const sent = [];

mock.module("../db.js", { namedExports: { prisma: fake } });
mock.module("nodemailer", {
  defaultExport: {
    createTransport: () => ({
      async sendMail(options) {
        sent.push(options);
        return { messageId: `m-${sent.length}` };
      },
    }),
  },
});

const { buildCreatorProfileStatusEmail, sendCreatorProfileStatusEmail, buildCreatorCollaborationEmail, sendCreatorCollaborationEmail, CREATOR_COLLAB_EMAIL_TYPES } =
  await import("./mailer.js");

test("fiecare status are subiect, titlu, status și butonul „Vezi profilul meu” spre contul influencerului", () => {
  for (const [kind, status] of [
    ["approved", "Aprobat"],
    ["changes_requested", "Modificări solicitate"],
    ["rejected", "Respins"],
    ["suspended", "Suspendat"],
  ]) {
    const mail = buildCreatorProfileStatusEmail({ kind, displayName: "Ana", path: "/influencer/creatori" });
    assert.ok(mail.subject.includes("Artfest Creators"), kind);
    assert.ok(mail.html.includes(status), kind);
    assert.ok(mail.html.includes('href="https://app.test/influencer/creatori"'), kind);
    assert.ok(mail.html.includes("Vezi profilul meu"), kind);
    assert.ok(mail.text.includes("https://app.test/influencer/creatori"), kind);
  }
  assert.throws(() => buildCreatorProfileStatusEmail({ kind: "altceva" }));
});

test("mesajul echipei și numele sunt escapate (fără HTML injectat)", () => {
  const mail = buildCreatorProfileStatusEmail({
    kind: "changes_requested",
    displayName: "<b>Ana</b>",
    message: 'Schimbă fotografia <script>alert("x")</script>',
  });
  assert.doesNotMatch(mail.html, /<script>|<b>Ana<\/b>/);
  assert.match(mail.html, /&lt;script&gt;/);
  assert.match(mail.text, /Schimbă fotografia/);
});

test("trimitere: EmailLog SENT cu template dedicat, expeditor no-reply, fără destinatar => eroare clară", async () => {
  await sendCreatorProfileStatusEmail({
    to: "ana@test.ro",
    userId: "u1",
    idempotencyKey: "creator_profile_event:e1",
    kind: "approved",
    displayName: "Ana",
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "ana@test.ro");
  assert.match(sent[0].subject, /aprobat/);
  assert.ok(!("List-Unsubscribe" in (sent[0].headers || {})), "email tranzacțional, nu de marketing");
  const [log] = fake.tables.emailLog;
  assert.deepEqual([log.status, log.template, log.toEmail], ["SENT", "creator_profile_approved", "ana@test.ro"]);

  await assert.rejects(sendCreatorProfileStatusEmail({ to: "", kind: "approved" }), /missing_recipient/);
});

test("oferte (1c): aprobată / modificări / respinsă - titlul ofertei escapat, buton spre „Ofertele mele”; profilul neschimbat", () => {
  for (const [kind, status] of [
    ["offer_approved", "Aprobată"],
    ["offer_changes_requested", "Modificări solicitate"],
    ["offer_rejected", "Respinsă"],
  ]) {
    const mail = buildCreatorProfileStatusEmail({ kind, displayName: "Ana", offerTitle: 'Reel <img src=x onerror="1">', message: "Mesaj", path: "/influencer/creatori/oferte" });
    assert.match(mail.subject, /Oferta ta Artfest Creators/, kind);
    assert.ok(mail.html.includes(status), kind);
    assert.ok(mail.html.includes('href="https://app.test/influencer/creatori/oferte"'), kind);
    assert.ok(mail.html.includes("Vezi ofertele mele"), kind);
    assert.doesNotMatch(mail.html, /<img src=x/, kind);
    assert.match(mail.text, /Oferta: Reel/, kind);
    assert.match(mail.text, /Vezi ofertele mele: https:\/\/app\.test\/influencer\/creatori\/oferte/, kind);
  }
  // emailurile de profil: fără rândul „Oferta” și fără linii goale noi
  const profileMail = buildCreatorProfileStatusEmail({ kind: "approved", displayName: "Ana" });
  assert.doesNotMatch(profileMail.text, /Oferta:/);
  assert.doesNotMatch(profileMail.html, />Oferta</);
  assert.doesNotMatch(profileMail.text, /\n\n\n/);
});

/* ---------------- colaborări (2a) ---------------- */

test("colaborări: fiecare eveniment are subiect, titlu, buton cu link direct și regula „fără plată / comision”", () => {
  assert.deepEqual([...CREATOR_COLLAB_EMAIL_TYPES].sort(), ["ACCEPTED", "CANCELED", "CLARIFICATION", "COMPLETED", "CONTENT_SUBMITTED", "CREATED", "REJECTED"]);
  for (const type of CREATOR_COLLAB_EMAIL_TYPES) {
    const { subject, html, text } = buildCreatorCollaborationEmail({ type, storeName: "Atelierul", creatorName: "Ana", fromLabel: "Ana", statusLabel: "Acceptată", path: "/vendor/influenceri/colaborari/c1" });
    assert.ok(subject.length > 10, type);
    assert.ok(html.includes('href="https://app.test/vendor/influenceri/colaborari/c1"'), type);
    assert.ok(text.includes("https://app.test/vendor/influenceri/colaborari/c1"), type);
    assert.match(text, /fără plată și fără comision Artfest/);
    assert.match(html, /nu un mesaj de marketing/);
  }
  assert.throws(() => buildCreatorCollaborationEmail({ type: "STARTED" }), /unknown_creator_collab_email/);
});

test("colaborări: numele și mesajul sunt escapate; mesajele lungi apar doar ca extras", () => {
  const { html, text, subject } = buildCreatorCollaborationEmail({
    type: "CLARIFICATION",
    storeName: '<img src=x onerror="alert(1)">',
    creatorName: "Ana",
    fromLabel: "<b>Magazin</b>",
    message: "<script>alert(1)</script>" + "x".repeat(900),
    path: "/influencer/creatori/colaborari/c1",
  });
  assert.ok(!html.includes("<script>") && !html.includes("<img src=x") && !html.includes("<b>Magazin"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(subject.includes("Mesaj nou de la <b>Magazin</b>"), "subiectul e text simplu");
  assert.ok(text.includes("…") && !text.includes("x".repeat(700)));
});

test("colaborări: trimitere cu EmailLog SENT (template creator_collab_<tip>), no-reply, tranzacțional", async () => {
  const before = sent.length;
  await sendCreatorCollaborationEmail({ to: "shop@test.ro", userId: "v1", idempotencyKey: "creator_collab_email:e1:v1", type: "ACCEPTED", storeName: "Atelierul", creatorName: "Ana", path: "/vendor/influenceri/colaborari/c1" });
  assert.equal(sent.length, before + 1);
  const mail = sent.at(-1);
  assert.equal(mail.to, "shop@test.ro");
  assert.match(mail.subject, /Ana a acceptat colaborarea/);
  assert.ok(!("List-Unsubscribe" in (mail.headers || {})));
  const log = fake.tables.emailLog.at(-1);
  assert.deepEqual([log.status, log.template, log.toEmail], ["SENT", "creator_collab_accepted", "shop@test.ro"]);
  await assert.rejects(sendCreatorCollaborationEmail({ to: "", type: "ACCEPTED" }), /missing_recipient/);
});
