// Emailurile abonamentelor Pro/Business (bun venit, discuții telefonice, Admin): conținut, escapare,
// link spre dashboard, EmailLog cu template dedicat, cheia de idempotență. Transport SMTP simulat.
//
// Rulare: node --experimental-test-module-mocks --test src/lib/mailer.planServices.test.js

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
import { CONTACT_TEXT } from "../services/planServices/common.js";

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

const { buildPlanServiceEmail, sendPlanServiceEmail, formatMeetingWhenRo, PLAN_SERVICE_CONTACT_TEXT } = await import("./mailer.js");

test("bun venit: textul convenit despre contactarea pentru domeniu și linkul spre dashboard", () => {
  const mail = buildPlanServiceEmail("subscription_welcome", {
    recipientName: "Ana",
    planName: "Pro",
    periodLabel: "lunar",
    priceLabel: "99 lei/lună",
    paidThrough: "4 februarie 2027",
    path: "/desktop#magazin-independent",
  });
  assert.equal(mail.subject, "Bun venit în Artfest Pro!");
  assert.ok(mail.text.includes(PLAN_SERVICE_CONTACT_TEXT));
  assert.equal(PLAN_SERVICE_CONTACT_TEXT, CONTACT_TEXT, "aceeași formulare ca în dashboard");
  assert.ok(mail.html.includes('href="https://app.test/desktop#magazin-independent"'));
  assert.ok(mail.html.includes("99 lei/lună"));
});

test("confirmare, reprogramare, anulare, reamintire: data în ora României, fără rezervarea domeniului", () => {
  const when = formatMeetingWhenRo("2027-03-29T05:00:00.000Z");
  assert.match(when, /29 martie 2027, ora 08:00/);
  const ctx = { when, previousWhen: formatMeetingWhenRo("2027-03-26T06:00:00.000Z"), phone: "0722111222", durationMinutes: 30, domainOpen: true };
  for (const kind of ["meeting_confirmed", "meeting_rescheduled", "meeting_cancelled", "meeting_reminder"]) {
    const mail = buildPlanServiceEmail(kind, ctx);
    assert.ok(mail.text.includes(when), kind);
    assert.ok(mail.subject.includes("Artfest"), kind);
  }
  assert.ok(buildPlanServiceEmail("meeting_confirmed", ctx).text.includes("nu reprezintă rezervarea domeniului"));
  assert.ok(buildPlanServiceEmail("meeting_rescheduled", ctx).text.includes("Programarea anterioară"));
  assert.throws(() => buildPlanServiceEmail("altceva", ctx));
});

test("valorile sunt escapate", () => {
  const mail = buildPlanServiceEmail("meeting_confirmed", { when: "x", phone: "<script>", durationMinutes: 30, preferredDomain: "a\"b" });
  assert.ok(!mail.html.includes("<script>"));
  assert.ok(mail.html.includes("&lt;script&gt;"));
});

test("trimitere: template dedicat, antete automate, fără destinatar = eroare", async () => {
  await sendPlanServiceEmail({ to: "ana@example.com", kind: "meeting_reminder", idempotencyKey: "meeting_reminder:m1", when: "mâine", phone: "0722" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "ana@example.com");
  assert.equal(sent[0].headers["Auto-Submitted"], "auto-generated");
  const log = fake.tables.emailLog.at(-1);
  assert.deepEqual([log.status, log.template, log.toEmail], ["SENT", "plan_service_meeting_reminder", "ana@example.com"]);
  await assert.rejects(sendPlanServiceEmail({ to: "", kind: "meeting_reminder" }), /missing_recipient/);
});

test("MAIL_PROVIDER=simulate: nimic nu pleacă (nici SMTP, nici Resend), EmailLog SENT cu provider simulate; ignorat în producție", async () => {
  const { mailSimulationActive } = await import("./mailer.js");
  const before = sent.length;
  process.env.MAIL_PROVIDER = "simulate";
  try {
    const res = await sendPlanServiceEmail({ to: "sim@example.com", kind: "meeting_reminder", when: "mâine", phone: "0722" });
    assert.equal(res.simulated, true);
    assert.equal(sent.length, before, "transportul SMTP nu a fost apelat");
    const log = fake.tables.emailLog.at(-1);
    assert.deepEqual([log.status, log.provider, log.toEmail], ["SENT", "simulate", "sim@example.com"]);
    assert.equal(mailSimulationActive({ MAIL_PROVIDER: "simulate", NODE_ENV: "production" }), false);
    assert.equal(mailSimulationActive({ MAIL_PROVIDER: "simulate", NODE_ENV: "development" }), true);
    // implicit în mediul local DEV verificat (MAIL_PROVIDER auto / nesetat); explicit smtp|resend trimite real
    const local = { NODE_ENV: "development", STRIPE_SECRET_KEY: "sk_test_x", APP_URL: "http://localhost:5173", DATABASE_URL: "postgresql://u:p@localhost:5432/artfest_test" };
    assert.equal(mailSimulationActive({ ...local, MAIL_PROVIDER: "auto" }), true);
    assert.equal(mailSimulationActive(local), true);
    assert.equal(mailSimulationActive({ ...local, MAIL_PROVIDER: "resend" }), false);
    assert.equal(mailSimulationActive({ ...local, RENDER: "true" }), false);
    assert.equal(mailSimulationActive({ ...local, MAIL_PROVIDER: "simulate", VERCEL: "1" }), false);
    assert.equal(mailSimulationActive({ ...local, APP_URL: "https://artfest.ro" }), false);
  } finally {
    process.env.MAIL_PROVIDER = "smtp";
  }
});
