// backend/src/lib/mailer.js
import { isDeployedServer, isVerifiedLocalStripeTest } from "../config/localStripeTest.js";
import nodemailer from "nodemailer";
import { prisma } from "../db.js";
import { Resend } from "resend";

import {
  verificationEmailTemplate,
  resetPasswordEmailTemplate,
  passwordStaleReminderEmailTemplate,
  suspiciousLoginWarningEmailTemplate,
  vendorFollowUpReminderEmailTemplate,
  guestSupportConfirmationTemplate,
  guestSupportReplyTemplate,
  emailChangeVerificationTemplate,
  invoiceIssuedEmailTemplate,
  vendorDeactivateConfirmTemplate,
  userSupportReplyTemplate,
} from "./emailTemplates.js";

import { signUnsubToken } from "./unsubscribe.js";
import { buildApiUnsubscribeUrl } from "./unsubscribeUrl.js";
import { createGuestOrderAccessToken } from "./guestOrderAccessToken.js";

const APP_URL = (process.env.APP_URL || process.env.FRONTEND_URL || "").replace(/\/+$/, "");
const BRAND_NAME = process.env.BRAND_NAME || "Artfest";

// IMPORTANT pentru one-click unsubscribe (List-Unsubscribe):
// Trebuie să fie un URL public HTTPS către backend (unde ai /unsubscribe).
const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || process.env.API_URL || "").replace(/\/+$/, "");
const UNSUBSCRIBE_BASE_URL = (PUBLIC_API_URL || APP_URL || "").replace(/\/+$/, "");

/**
 * Provider selection:
 * - MAIL_PROVIDER=smtp | resend | auto
 *   - auto: dacă există RESEND_API_KEY => resend, altfel smtp
 */
const MAIL_PROVIDER = (process.env.MAIL_PROVIDER || "auto").toLowerCase();

/*
 * Simulare: emailul NU pleacă nicăieri (nici Resend, nici SMTP); se scrie în EmailLog (status SENT,
 * provider "simulate") și în consolă. Activă cu MAIL_PROVIDER=simulate (în afara producției) și
 * IMPLICIT în mediul local DEV verificat (config/localStripeTest.js) cât timp MAIL_PROVIDER nu cere
 * explicit "smtp" sau "resend". Niciodată pe un server publicat.
 */
export function mailSimulationActive(env = process.env) {
  if (env.NODE_ENV === "production" || isDeployedServer(env)) return false;
  const provider = String(env.MAIL_PROVIDER || "auto").toLowerCase();
  if (provider === "simulate") return true;
  return provider === "auto" && isVerifiedLocalStripeTest(env);
}

function resolveProvider() {
  if (mailSimulationActive()) return "simulate";
  if (MAIL_PROVIDER === "smtp" || MAIL_PROVIDER === "resend") return MAIL_PROVIDER;
  return process.env.RESEND_API_KEY ? "resend" : "smtp";
}

/** Providerul folosit acum ("resend" | "smtp") - doar Resend are idempotență la trimitere. */
export function currentMailProvider() {
  return resolveProvider();
}

/**
 * Logo pentru email (URL, fără CID/attachments).
 * Prioritate:
 * 1) EMAIL_LOGO_URL
 * 2) R2_PUBLIC_BASE_URL + EMAIL_LOGO_KEY
 * 3) fallback
 */
const EMAIL_LOGO_URL =
  process.env.EMAIL_LOGO_URL ||
  (process.env.R2_PUBLIC_BASE_URL && process.env.EMAIL_LOGO_KEY
    ? `${process.env.R2_PUBLIC_BASE_URL.replace(/\/+$/, "")}/${String(process.env.EMAIL_LOGO_KEY).replace(
        /^\/+/,
        ""
      )}`
    : "https://media.artfest.ro/branding/LogoArtfest.png");

/**
 * Configurare senders (Zoho SMTP) - compatibil cu variabilele tale:
 * SMTP_USER_NOREPLY / SMTP_PASS_NOREPLY etc.
 */
function sanitizeEmailValue(v) {
  // în .env ai avut un punct la final: contact@artfest.ro.
  // îl curățăm ca să nu ajungă în reply-to/from
  const s = (v || "").trim();
  return s.endsWith(".") ? s.slice(0, -1) : s;
}
const CONTACT_EMAIL =
  sanitizeEmailValue(process.env.EMAIL_REPLY_TO_CONTACT) ||
  sanitizeEmailValue(process.env.SMTP_USER_CONTACT) ||
  undefined;

const SUPPORT_EMAIL =
  sanitizeEmailValue(process.env.EMAIL_REPLY_TO_SUPPORT) ||
  sanitizeEmailValue(process.env.SMTP_USER_SUPPORT) ||
  undefined;

const SENDERS = {
  noreply: {
    user: sanitizeEmailValue(process.env.SMTP_USER_NOREPLY),
    pass: process.env.SMTP_PASS_NOREPLY,
    from: process.env.EMAIL_FROM_NOREPLY || `Artfest <${sanitizeEmailValue(process.env.SMTP_USER_NOREPLY) || ""}>`,
    replyTo: sanitizeEmailValue(process.env.EMAIL_REPLY_TO_CONTACT) || undefined,
  },

  contact: {
    user: sanitizeEmailValue(process.env.SMTP_USER_CONTACT),
    pass: process.env.SMTP_PASS_CONTACT,
    from: process.env.EMAIL_FROM_CONTACT || `Artfest <${sanitizeEmailValue(process.env.SMTP_USER_CONTACT) || ""}>`,
    replyTo:
      sanitizeEmailValue(process.env.EMAIL_REPLY_TO_CONTACT) ||
      sanitizeEmailValue(process.env.SMTP_USER_CONTACT) ||
      undefined,
  },

  // ✅ NOU: support@ (pentru Guest Support)
  support: {
    user: sanitizeEmailValue(process.env.SMTP_USER_SUPPORT),
    pass: process.env.SMTP_PASS_SUPPORT,
    from:
      process.env.EMAIL_FROM_SUPPORT ||
      `Artfest Support <${sanitizeEmailValue(process.env.SMTP_USER_SUPPORT) || ""}>`,
    replyTo:
      sanitizeEmailValue(process.env.EMAIL_REPLY_TO_SUPPORT) ||
      sanitizeEmailValue(process.env.SMTP_USER_SUPPORT) ||
      undefined,
  },

  admin: {
    user: sanitizeEmailValue(process.env.SMTP_USER_ADMIN),
    pass: process.env.SMTP_PASS_ADMIN,
    from: process.env.EMAIL_FROM_ADMIN || `Artfest <${sanitizeEmailValue(process.env.SMTP_USER_ADMIN) || ""}>`,
    replyTo: sanitizeEmailValue(process.env.EMAIL_REPLY_TO_CONTACT) || undefined,
  },
};

// cache transportere SMTP
const transportCache = new Map();

export function makeTransport(senderKey = "noreply") {
  const port = Number(process.env.SMTP_PORT || 587);
  const host = process.env.SMTP_HOST;
  if (!host) throw new Error("Missing SMTP_HOST");

  const sender = SENDERS[senderKey];
  if (!sender) throw new Error(`Unknown senderKey: ${senderKey}`);
  if (!sender.user) throw new Error(`Missing SMTP_USER for sender "${senderKey}"`);
  if (!sender.pass) throw new Error(`Missing SMTP_PASS for sender "${senderKey}"`);

  const cacheKey = `${senderKey}:${sender.user}:${host}:${port}`;
  if (transportCache.has(cacheKey)) return transportCache.get(cacheKey);

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465, // Zoho 587 => STARTTLS (secure:false)
    auth: { user: sender.user, pass: sender.pass },
  });

  transportCache.set(cacheKey, transporter);
  return transporter;
}

function senderEnvelope(senderKey = "noreply", opts = {}) {
  const sender = SENDERS[senderKey];
  const replyTo = opts?.replyTo ? sanitizeEmailValue(opts.replyTo) : sender?.replyTo;

  return {
    from: sender?.from,
    ...(replyTo ? { replyTo } : {}),
  };
}

/* ============================================================
   TEMPLATE HELPERS (logo URL-only)
============================================================ */
async function withLogo(templateFn, props = {}) {
  // Nu mai trimitem logoCid, nu mai atașăm nimic.
  return templateFn({
    brandName: BRAND_NAME,
    logoUrl: EMAIL_LOGO_URL,
    ...props,
  });
}

const AUTO_HEADERS = {
  "Auto-Submitted": "auto-generated",
  "X-Auto-Response-Suppress": "All",
  Precedence: "bulk",
};

/* ============================================================
   UNSUBSCRIBE (one-click)
============================================================ */
function buildUnsubscribeLink({ email, category = "marketing" }) {
  if (!UNSUBSCRIBE_BASE_URL) return null;

  const token = signUnsubToken({
    email: String(email || "").trim().toLowerCase(),
    category,
    ts: Date.now(),
  });

  return `${UNSUBSCRIBE_BASE_URL}/unsubscribe?token=${encodeURIComponent(token)}`;
}

function buildListUnsubscribeHeaders({ email, category = "marketing" }) {
  const url = buildUnsubscribeLink({ email, category });
  if (!url) return {};

  return {
    "List-Unsubscribe": `<${url}>`,
    // RFC 8058 one-click
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/* ============================================================
   HELPERS
============================================================ */
// „28 octombrie la 14:30” (ora României)
function formatBucharestDateTime(value) {
  try {
    return new Intl.DateTimeFormat("ro-RO", {
      hour: "2-digit",
      minute: "2-digit",
      day: "numeric",
      month: "long",
      timeZone: "Europe/Bucharest",
    })
      .format(new Date(value));
  } catch {
    return String(value || "");
  }
}

function formatMoney(value, currency = "RON") {
  const v = Number(value || 0);
  return new Intl.NumberFormat("ro-RO", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(v);
}

function stripHtml(html = "") {
  return String(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/* ============================================================
   EMAIL LOGGING (Prisma EmailLog)
============================================================ */
function safeStr(v, max = 1000) {
  const s = v == null ? "" : String(v);
  return s.length > max ? s.slice(0, max) : s;
}

async function createEmailLogQueued({
  userId = null,
  toEmail,
  toName = null,
  senderKey,
  fromEmail = null,
  replyTo = null,
  template = null,
  subject,
  provider = "smtp",
  orderId = null,
  ticketId = null,
}) {
  try {
    return await prisma.emailLog.create({
      data: {
        userId,
        toEmail,
        toName,
        senderKey,
        fromEmail,
        replyTo,
        template,
        subject,
        provider,
        status: "QUEUED",
        orderId,
        ticketId,
      },
      select: { id: true },
    });
  } catch {
    return null;
  }
}

async function markEmailLogSent(id, meta = {}) {
  try {
    return await prisma.emailLog.update({
      where: { id },
      data: {
        status: "SENT",
        sentAt: new Date(),
        messageId: meta.messageId ? safeStr(meta.messageId, 255) : null,
        provider: meta.provider ? safeStr(meta.provider, 64) : null,
        error: null,
      },
    });
  } catch {
    return null;
  }
}

async function markEmailLogFailed(id, err) {
  try {
    const msg = safeStr(err?.message || err || "unknown_error", 1000);
    return await prisma.emailLog.update({
      where: { id },
      data: { status: "FAILED", error: msg },
    });
  } catch {
    return null;
  }
}

/* ============================================================
   RESEND
============================================================ */
function getResendClient() {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw Object.assign(new Error("Missing RESEND_API_KEY"), { provider: "resend", deliveryDefinitelyFailed: true });
  return new Resend(key);
}

function normalizeToArray(to) {
  if (!to) return [];
  if (Array.isArray(to)) return to.filter(Boolean);
  return [String(to)];
}

/*
 * Clasificarea unui eșec Resend (SDK 6.x întoarce { error: { statusCode, name } }
 * și pentru excepțiile de rețea - statusCode null - deci un timeout NU e o
 * dovadă că emailul nu a plecat):
 *   - 4xx cu cod HTTP (cerere respinsă: validare, domeniu, rate limit), exceptând
 *     408 (timeout) și 409 (conflict de idempotență)       -> sigur NETRIMIS;
 *   - fără cod HTTP (rețea / timeout), 408, 409, 5xx        -> INCERT.
 * Cu cheie de idempotență, o retrimitere cu ACEEAȘI cheie e deduplicată de
 * Resend (24h) -> err.idempotentRetrySafe.
 */
export function classifyResendFailure(error, { idempotencyKey = null } = {}) {
  const statusCode = Number.isFinite(Number(error?.statusCode)) && error?.statusCode != null ? Number(error.statusCode) : null;
  const definite = statusCode != null && statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 409;
  return {
    statusCode,
    deliveryDefinitelyFailed: definite,
    deliveryUncertain: !definite,
    idempotentRetrySafe: !definite && Boolean(idempotencyKey),
  };
}

async function sendViaResend({ mailOptions, idempotencyKey = null }) {
  const resend = getResendClient();

  const to = normalizeToArray(mailOptions.to);
  // fără nicio cerere trimisă: eșec sigur
  if (!to.length) throw Object.assign(new Error("Missing 'to'"), { provider: "resend", deliveryDefinitelyFailed: true });
  if (!mailOptions.from) throw Object.assign(new Error("Missing 'from'"), { provider: "resend", deliveryDefinitelyFailed: true });

  const payload = {
  from: mailOptions.from,
  to,
  subject: mailOptions.subject,
  ...(mailOptions.replyTo ? { reply_to: mailOptions.replyTo } : {}),
  ...(mailOptions.html ? { html: mailOptions.html } : {}),
  ...(mailOptions.text ? { text: mailOptions.text } : {}),
  ...(mailOptions.headers ? { headers: mailOptions.headers } : {}),
  ...(mailOptions.attachments
    ? { attachments: mailOptions.attachments }
    : {}),
};

  const out = await resend.emails.send(payload, idempotencyKey ? { idempotencyKey: String(idempotencyKey).slice(0, 256) } : {});

  if (out?.error) {
    const err = new Error(out.error?.message || "Resend error");
    Object.assign(err, { provider: "resend", resendErrorName: out.error?.name || null }, classifyResendFailure(out.error, { idempotencyKey }));
    throw err;
  }

  return {
    provider: "resend",
    messageId: out?.data?.id || out?.id || null,
    raw: out,
  };
}

/* ============================================================
   SEND (logged) - provider switch (smtp / resend)
============================================================ */
async function sendMailLogged({
  senderKey,
  to,
  subject,
  template = null,
  userId = null,
  orderId = null,
  ticketId = null,
  toName = null,
  headers = null,
  mailOptions,
  // doar Resend: aceeași cheie la reîncercări -> fără email dublat
  idempotencyKey = null,
  // rândul EmailLog rezervat deja de claimEmailOnce
  logId = null,
}) {
  const provider = resolveProvider();

  const sender = SENDERS[senderKey] || {};
  const fromEmail = sender.user || null; // pentru log
  const replyTo = mailOptions?.replyTo || sender.replyTo || null;

  const log = logId ? { id: logId } : await createEmailLogQueued({
    userId,
    toEmail: to,
    toName,
    senderKey,
    fromEmail,
    replyTo,
    template,
    subject,
    provider,
    orderId,
    ticketId,
  });

  try {
    if (provider === "simulate") {
      const messageId = `simulated-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      console.info(`[mailer] EMAIL SIMULAT (netrimis): template=${template || "-"} subiect="${subject}" log=${log?.id || "-"}`);
      if (log?.id) await markEmailLogSent(log.id, { provider: "simulate", messageId });
      return { messageId, simulated: true };
    }

    if (provider === "resend") {
      const res = await sendViaResend({
        mailOptions: {
          ...mailOptions,
          headers: headers || mailOptions.headers,
        },
        idempotencyKey,
      });

      if (log?.id) {
        await markEmailLogSent(log.id, { provider: "resend", messageId: res?.messageId });
      }

      return res;
    }

    // SMTP
    const transporter = makeTransport(senderKey);

    const res = await transporter.sendMail({
      ...mailOptions,
      headers: headers || mailOptions.headers,
    });

    if (log?.id) {
      await markEmailLogSent(log.id, { provider: "smtp", messageId: res?.messageId });
    }

    return res;
  } catch (err) {
    if (err && typeof err === "object" && !err.provider) err.provider = provider;
    if (log?.id) await markEmailLogFailed(log.id, err);
    throw err;
  }
}

/* ============================================================
   GUEST SUPPORT EMAILS (sender: support@) ✅
============================================================ */
export async function sendGuestSupportConfirmationEmail({
  to,
  name,
  subject,
  message,
  userId = null,
  ticketId = null,
}) {
  const { html, text, subject: emailSubject } = await withLogo(guestSupportConfirmationTemplate, {
    name,
    subject,
    message,
  });

  return sendMailLogged({
    senderKey: "noreply", // ✅ confirmarea pleacă de la noreply
    to,
    subject: emailSubject,
    template: "guest_support_confirmation",
    userId,
    ticketId,
    toName: name || null,
    mailOptions: {
      ...senderEnvelope("noreply", { replyTo: SUPPORT_EMAIL }), // ✅ reply către suport
      to,
      subject: emailSubject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

export async function sendGuestSupportReplyEmail({
  to,
  name,
  subject,
  reply,
  userId = null,
  ticketId = null,
}) {
  const { html, text, subject: emailSubject } = await withLogo(guestSupportReplyTemplate, {
    name,
    subject,
    reply,
  });

  return sendMailLogged({
    senderKey: "support",
    to,
    subject: emailSubject,
    template: "guest_support_reply",
    userId,
    ticketId,
    toName: name || null,
    mailOptions: {
      ...senderEnvelope("support"),
      to,
      subject: emailSubject,
      html,
      text,
    },
  });
}

/* ============================================================
   AUTH / SECURITY EMAILS (sender: no-reply@)
============================================================ */
export async function sendVerificationEmail({ to, code, ttlMin = 10, userId = null }) {
  const { html, text, subject } = await withLogo(verificationEmailTemplate, { code, ttlMin });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "verify_email_code",
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

export async function sendPasswordResetEmail({ to, link, userId = null }) {
  const { html, text, subject } = await withLogo(resetPasswordEmailTemplate, { link });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "reset_password",
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

export async function sendEmailChangeVerificationEmail({ to, link, userId = null }) {
  const { html, text, subject } = await withLogo(emailChangeVerificationTemplate, { link });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "email_change_verify",
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   MARKETING (sender: no-reply@)  + one-click unsubscribe headers
============================================================ */
export async function sendMarketingEmail({ to, subject, html, preheader, userId = null }) {
  if (!to || !subject || !html) return;

  const unsubUrl = buildUnsubscribeLink({ email: to, category: "marketing" });
  const listUnsubHeaders = buildListUnsubscribeHeaders({ email: to, category: "marketing" });

  const finalHtml = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  ${
    preheader
      ? `<span style="display:none !important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;">${preheader}</span>`
      : ""
  }
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border-radius:12px;padding:18px 16px;border:1px solid #e5e7eb;">
    ${html}
  </div>
</div>`.trim();

  const text = [
    stripHtml(html),
    "",
    `Primești acest email pentru că ți-ai dat acordul să primești comunicări de marketing de la ${BRAND_NAME}.`,
    unsubUrl ? `Dezabonare: ${unsubUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "marketing",
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html: finalHtml,
      text,
      headers: {
        ...AUTO_HEADERS,
        ...listUnsubHeaders,
      },
    },
  });
}

/* ============================================================
   TÂRG - REZERVARE ONLINE NOUĂ (doar către adresa Admin configurată)
   Fără datele personale ale clientului: doar numărul, totalul și linkul către Admin.
============================================================ */
export async function sendFairReservationAdminEmail({ to, reference, itemCount, totalLabel, pickupLabel, paymentLabel, link, idempotencyKey = null }) {
  if (!to || !reference || !link) return;
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);
  const subject = `Rezervare online nouă ${reference} – Târgul Artfest`;
  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="background:#ffffff;border-radius:12px;padding:18px 16px;border:1px solid #e5e7eb;">
    <h2 style="margin:0 0 12px;font-size:18px;color:#111827">Rezervare online nouă: ${esc(reference)}</h2>
    <p style="margin:0 0 6px;color:#374151">Produse: <strong>${esc(itemCount)}</strong></p>
    <p style="margin:0 0 6px;color:#374151">Total estimat: <strong>${esc(totalLabel)}</strong> (${esc(paymentLabel)})</p>
    <p style="margin:0 0 16px;color:#374151">Data preferată de ridicare: <strong>${esc(pickupLabel)}</strong></p>
    <a href="${esc(link)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:8px">Deschide rezervarea în Admin</a>
    <p style="margin:16px 0 0;color:#6b7280;font-size:12px">Solicitarea nu este confirmată automat: verifică disponibilitatea și contactează clientul din Admin.</p>
  </div>
</div>`.trim();
  const text = [`Rezervare online nouă: ${reference}`, `Produse: ${itemCount}`, `Total estimat: ${totalLabel} (${paymentLabel})`, `Ridicare: ${pickupLabel}`, `Admin: ${link}`].join("\n");
  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "fair_reservation_admin",
    idempotencyKey,
    mailOptions: { ...senderEnvelope("noreply"), to, subject, html, text, headers: { ...AUTO_HEADERS } },
  });
}

/* ============================================================
   INACTIVE ACCOUNT (sender: no-reply@)
============================================================ */
export async function sendInactiveAccountWarningEmail({ to, deleteAt, userId = null }) {
  if (!to || !deleteAt) return;

  const dateStr = deleteAt.toLocaleDateString("ro-RO", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  const subject = "Contul tău va fi șters pentru inactivitate";

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <h2 style="color:#111827;margin:0 0 12px;">Contul tău este inactiv</h2>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Contul tău pe <strong>${BRAND_NAME}</strong> nu a mai fost folosit de mult timp.
  </p>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Din motive de securitate și protecția datelor, contul va fi <strong>șters definitiv</strong> dacă nu te conectezi până la data de <strong>${dateStr}</strong>.
  </p>
  <p style="color:#374151;margin:0 0 16px;line-height:1.5;">
    Pentru a păstra contul activ, autentifică-te în platformă înainte de această dată.
  </p>
  ${
    APP_URL
      ? `<p style="text-align:center;margin:24px 0 0;">
           <a href="${APP_URL}" style="background:#4f46e5;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
             Mergi la ${BRAND_NAME}
           </a>
         </p>`
      : ""
  }
  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.
  </p>
</div>`.trim();

  const text = [
    `Contul tău pe ${BRAND_NAME} este inactiv.`,
    `Va fi șters definitiv dacă nu te conectezi până la data de ${dateStr}.`,
    APP_URL ? `Poți accesa platforma la: ${APP_URL}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "inactive_account_warning",
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   ORDERS (sender: no-reply@)
============================================================ */
export async function sendOrderConfirmationEmail({
  to,
  order,
  items,
  storeAddresses,
  userId = null,

  /*
   * Pentru guest putem trimite
   * direct linkul securizat către
   * pagina comenzii.
   */
  actionUrl = null,

  /*
   * Guest: link securizat către pagina de retur a comenzii
   * (/retur-guest/:id?token=...). Fără token -> fără CTA.
   */
  returnUrl = null,

  /*
   * Guest / user normal.
   */
  isGuest = false,

  /*
   * Pentru flow-ul de plată guest.
   */
  paymentMethod = null,
  paymentPending = false,
}) {
  if (!to || !order) {
    return;
  }

  const currency =
    order.currency ||
    "RON";

  const total =
    formatMoney(
      order.total,
      currency
    );

  const subtotal =
    formatMoney(
      order.subtotal,
      currency
    );

  const shippingTotal =
    formatMoney(
      order.shippingTotal,
      currency
    );

  const address =
    order.shippingAddress ||
    {};

  const customerName =
    address.name ||
    `${address.lastName || ""} ${address.firstName || ""}`.trim() ||
    order.customerName ||
    "client";

  /*
   * Numărul public al comenzii.
   */
  const displayNo =
    order.orderNumber ||
    order.id;

  /*
   * USER:
   * /comenzile-mele?order=...
   *
   * GUEST:
   * actionUrl primit din ruta care
   * creează comanda:
   *
   * /comanda-guest/:id?token=...
   */
  const orderLink =
    actionUrl ||
    (
      APP_URL
        ? `${APP_URL}/comenzile-mele?order=${encodeURIComponent(
            order.id
          )}`
        : null
    );

const normalizedPaymentMethod =
  String(
    paymentMethod ||
      order?.paymentMethod ||
      ""
  )
    .trim()
    .toUpperCase();

const isGuestCardPending =
  isGuest === true &&
  normalizedPaymentMethod === "CARD" &&
  paymentPending === true &&
  Boolean(orderLink);

// CTA retur doar pentru guest și doar cu link securizat (token) disponibil
const guestReturnUrl =
  isGuest === true && returnUrl ? returnUrl : null;

const orderButtonLabel =
  isGuestCardPending
    ? "Vezi comanda / Finalizează plata"
    : isGuest
      ? "Vezi comanda"
      : "Vezi comanda în contul tău";

  const itemsRows =
    (
      items ||
      []
    )
      .map(
        (it) => `
<tr>
  <td
    style="
      padding:8px;
      border-bottom:1px solid #e5e7eb;
      color:#374151;
    "
  >
    ${it.title || "Produs"}
  </td>

  <td
    style="
      padding:8px;
      border-bottom:1px solid #e5e7eb;
      text-align:center;
      color:#374151;
    "
  >
    x${Number(it.qty || 1)}
  </td>

  <td
    style="
      padding:8px;
      border-bottom:1px solid #e5e7eb;
      text-align:right;
      color:#374151;
    "
  >
    ${formatMoney(
      Number(it.price || 0) *
        Number(it.qty || 1),
      currency
    )}
  </td>
</tr>
`
      )
      .join("") ||
    `
<tr>
  <td
    colspan="3"
    style="
      padding:12px;
      text-align:center;
      color:#6b7280;
    "
  >
    Produsele comenzii nu sunt disponibile.
  </td>
</tr>
`;

  /* =========================================================
     Adrese magazine - identificarea vânzătorului în confirmarea
     comenzii (informare OUG 34/2014), NU instrucțiuni de retur: adresa
     de retur se comunică doar după acceptarea returului.
  ========================================================= */

  const safeStoreAddresses =
    Array.isArray(
      storeAddresses
    )
      ? storeAddresses
      : [];

  const storeAddressesHtml =
    safeStoreAddresses.length
      ? `
        <h3
          style="
            color:#111827;
            margin:20px 0 8px;
            font-size:16px;
          "
        >
          Adrese magazine
        </h3>

        ${safeStoreAddresses
          .map(
            (store) => `
          <div
            style="
              background:#f9fafb;
              border:1px solid #e5e7eb;
              border-radius:10px;
              padding:12px;
              margin-bottom:8px;
              color:#374151;
              line-height:1.5;
            "
          >
            ${
              store?.name
                ? `<strong>${store.name}</strong><br>`
                : ""
            }

            ${
              store?.address ||
              ""
            }

            ${
              store?.city
                ? `<br>${store.city}`
                : ""
            }

            ${
              store?.county
                ? `, ${store.county}`
                : ""
            }
          </div>
        `
          )
          .join("")}
      `
      : "";

  const storeAddressesTextLines =
    safeStoreAddresses
      .map(
        (store) => {
          return [
            store?.name ||
              "",
            [
              store?.address,
              store?.city,
              store?.county,
            ]
              .filter(Boolean)
              .join(", "),
          ]
            .filter(Boolean)
            .join(" - ");
        }
      )
      .filter(Boolean);

  /* =========================================================
     Subject
  ========================================================= */

  const emailSubject =
    `Confirmare comandă #${displayNo} - ${BRAND_NAME}`;

  /* =========================================================
     HTML
  ========================================================= */

  const html = `
<div
  style="
    font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;
    max-width:640px;
    margin:auto;
    padding:20px;
    background:#f9fafb;
    border-radius:12px;
  "
>
  <div
    style="
      text-align:center;
      margin-bottom:20px;
    "
  >
    <img
      src="${EMAIL_LOGO_URL}"
      alt="${BRAND_NAME} logo"
      width="120"
      style="
        display:block;
        margin:0 auto;
        border:0;
        outline:none;
        text-decoration:none;
        max-width:120px;
        height:auto;
      "
    >
  </div>

  <div
    style="
      background:#ffffff;
      border-radius:14px;
      padding:22px;
      border:1px solid #e5e7eb;
    "
  >
    <h2
      style="
        color:#111827;
        margin:0 0 12px;
      "
    >
      Mulțumim pentru comandă!
    </h2>

    <p
      style="
        color:#374151;
        margin:0 0 10px;
        line-height:1.6;
      "
    >
      Bună,
      <strong>${customerName}</strong>!
    </p>

    <p
      style="
        color:#374151;
        margin:0 0 16px;
        line-height:1.6;
      "
    >
      Comanda ta pe
      <strong>${BRAND_NAME}</strong>
      a fost înregistrată și trimisă către
      ${
        isGuest
          ? "artizan."
          : "magazin."
      }
    </p>

    <div
      style="
        background:#f8f6f4;
        border-radius:10px;
        padding:14px;
        margin-bottom:18px;
      "
    >
      <p
        style="
          margin:0 0 6px;
          color:#374151;
        "
      >
        <strong>Număr comandă:</strong>
        #${displayNo}
      </p>

      <p
        style="
          margin:0;
          color:#374151;
        "
      >
        <strong>Metodă de plată:</strong>
        ${
          order.paymentMethod ===
          "COD"
            ? "Plată la livrare (ramburs)"
            : "Card online"
        }
      </p>
    </div>

    ${
      isGuest
        ? `
          <div
            style="
              background:#fffaf0;
              border:1px solid #f0dba5;
              border-radius:10px;
              padding:14px;
              margin-bottom:18px;
              color:#5f4b30;
              line-height:1.6;
            "
          >
            <strong>
              Ai plasat comanda fără cont.
            </strong>

            <br>

            Poți urmări comanda folosind linkul securizat din acest email.
            Nu este nevoie să îți creezi cont Artfest.
          </div>
        `
        : ""
    }

    <h3
      style="
        color:#111827;
        margin:20px 0 8px;
        font-size:16px;
      "
    >
      Produse
    </h3>

    <table
      width="100%"
      cellspacing="0"
      cellpadding="0"
      style="
        width:100%;
        border-collapse:collapse;
        margin-bottom:18px;
      "
    >
      <thead>
        <tr>
          <th
            style="
              padding:8px;
              text-align:left;
              border-bottom:1px solid #d1d5db;
              color:#6b7280;
              font-size:12px;
            "
          >
            Produs
          </th>

          <th
            style="
              padding:8px;
              text-align:center;
              border-bottom:1px solid #d1d5db;
              color:#6b7280;
              font-size:12px;
            "
          >
            Cant.
          </th>

          <th
            style="
              padding:8px;
              text-align:right;
              border-bottom:1px solid #d1d5db;
              color:#6b7280;
              font-size:12px;
            "
          >
            Total
          </th>
        </tr>
      </thead>

      <tbody>
        ${itemsRows}
      </tbody>

      <tfoot>
        <tr>
          <td
            colspan="2"
            style="
              padding:8px;
              text-align:right;
              color:#6b7280;
            "
          >
            Subtotal
          </td>

          <td
            style="
              padding:8px;
              text-align:right;
              color:#374151;
            "
          >
            ${subtotal}
          </td>
        </tr>

        <tr>
          <td
            colspan="2"
            style="
              padding:8px;
              text-align:right;
              color:#6b7280;
            "
          >
            Transport
          </td>

          <td
            style="
              padding:8px;
              text-align:right;
              color:#374151;
            "
          >
            ${shippingTotal}
          </td>
        </tr>

        <tr>
          <td
            colspan="2"
            style="
              padding:10px 8px;
              text-align:right;
              border-top:1px solid #e5e7eb;
              color:#111827;
            "
          >
            <strong>Total</strong>
          </td>

          <td
            style="
              padding:10px 8px;
              text-align:right;
              border-top:1px solid #e5e7eb;
              color:#111827;
            "
          >
            <strong>${total}</strong>
          </td>
        </tr>
      </tfoot>
    </table>

    <h3
      style="
        color:#111827;
        margin:20px 0 8px;
        font-size:16px;
      "
    >
      Adresă livrare
    </h3>

    <p
      style="
        color:#374151;
        margin:0 0 16px;
        line-height:1.5;
      "
    >
      ${customerName}<br>

      ${
        address.street ||
        ""
      }<br>

      ${`${address.postalCode || ""} ${address.city || ""}`.trim()}<br>

      ${
        address.county ||
        ""
      }

      ${
        address.phone
          ? `<br>Tel: ${address.phone}`
          : ""
      }
    </p>

    ${storeAddressesHtml}
${
  isGuestCardPending
    ? `
      <div
        style="
          margin:20px 0;
          padding:16px;
          border-radius:12px;
          background:#fff8eb;
          border:1px solid #ead6ad;
        "
      >
        <div
          style="
            color:#4d3c32;
            font-weight:700;
            margin-bottom:6px;
          "
        >
          Plata comenzii
        </div>

        <div
          style="
            color:#5f5149;
            font-size:14px;
            line-height:1.6;
          "
        >
          Ai ales plata cu cardul.

          Dacă nu ai finalizat plata, comanda ta este păstrată.
          Poți reveni oricând în pagina comenzii și poți apăsa
          <strong>„Achită acum”</strong>.
        </div>
      </div>
    `
    : ""
}
    ${
      orderLink
        ? `
          <p
            style="
              text-align:center;
              margin:24px 0 12px;
            "
          >
            <a
              href="${orderLink}"
              style="
                background:#6f4e43;
                color:#ffffff;
                padding:13px 22px;
                border-radius:10px;
                text-decoration:none;
                font-weight:700;
                display:inline-block;
              "
            >
              ${orderButtonLabel}
            </a>
          </p>

          <p
            style="
              color:#6b7280;
              font-size:12px;
              margin:0 0 8px;
              text-align:center;
              word-break:break-all;
            "
          >
            Dacă butonul nu funcționează,
            accesează:
            <a
              href="${orderLink}"
              style="
                color:#6f4e43;
              "
            >
              ${orderLink}
            </a>
          </p>
        `
        : ""
    }

    ${
      guestReturnUrl
        ? `
          <p
            style="
              text-align:center;
              margin:16px 0 8px;
            "
          >
            <a
              href="${guestReturnUrl}"
              style="
                background:#ffffff;
                color:#6f4e43;
                border:1px solid #6f4e43;
                padding:11px 20px;
                border-radius:10px;
                text-decoration:none;
                font-weight:700;
                display:inline-block;
              "
            >
              Solicită / urmărește returul
            </a>
          </p>

          <p
            style="
              color:#6b7280;
              font-size:12px;
              margin:0 0 8px;
              text-align:center;
              word-break:break-all;
            "
          >
            Retur pentru această comandă:
            <a
              href="${guestReturnUrl}"
              style="
                color:#6f4e43;
              "
            >
              ${guestReturnUrl}
            </a>
          </p>
        `
        : ""
    }

    ${
      isGuest
        ? `
          <p
            style="
              color:#6b7280;
              font-size:12px;
              margin:16px 0 0;
              line-height:1.5;
              text-align:center;
            "
          >
            Păstrează acest email. Linkul de mai sus îți oferă acces securizat
            la detaliile comenzii.
          </p>
        `
        : ""
    }
  </div>

  <p
    style="
      font-size:12px;
      color:#9ca3af;
      text-align:center;
      margin:20px 0 0;
    "
  >
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>
`.trim();

  /* =========================================================
     Text fallback
  ========================================================= */

  const textLines = [
    `Mulțumim pentru comandă, ${customerName}!`,
    "",
    `Comanda ta pe ${BRAND_NAME} a fost înregistrată.`,
    `Număr comandă: ${displayNo}`,

    `Metodă de plată: ${
      order.paymentMethod ===
      "COD"
        ? "Plată la livrare (ramburs)"
        : "Card online"
    }`,

    "",

    isGuest
      ? "Ai plasat comanda fără cont. Poți urmări comanda folosind linkul securizat primit în acest email."
      : "",

    "Produse:",

    ...(
      items ||
      []
    ).map(
      (it) =>
        `- ${
          it.title ||
          "Produs"
        } x${Number(
          it.qty || 1
        )} = ${formatMoney(
          Number(
            it.price ||
            0
          ) *
            Number(
              it.qty ||
              1
            ),
          currency
        )}`
    ),

    "",

    `Subtotal: ${subtotal}`,
    `Transport: ${shippingTotal}`,
    `Total: ${total}`,

    "",

    "Adresă livrare:",

    customerName,

    address.street ||
      "",

    `${address.postalCode || ""} ${address.city || ""}`.trim(),

    address.county ||
      "",

    address.phone
      ? `Tel: ${address.phone}`
      : "",

    "",

    storeAddressesTextLines.length
      ? "Adrese magazine:"
      : "",

    ...storeAddressesTextLines,

    "",

    orderLink
      ? `${
          isGuest
            ? "Vezi comanda"
            : "Poți vedea comanda aici"
        }: ${orderLink}`
      : "",

    guestReturnUrl
      ? `Solicită / urmărește returul: ${guestReturnUrl}`
      : "",

    isGuest
      ? "Păstrează acest email pentru a putea reveni la comandă."
      : "",
  ].filter(
    Boolean
  );

  const text =
    textLines.join(
      "\n"
    );

  /* =========================================================
     Send
  ========================================================= */

  return sendMailLogged({
    senderKey:
      "noreply",

    to,

    subject:
      emailSubject,

    template:
      "order_confirmation",

    userId,

    orderId:
      order.id,

    toName:
      customerName,

    mailOptions: {
      ...senderEnvelope(
        "noreply"
      ),

      to,

      subject:
        emailSubject,

      html,

      text,

      headers:
        AUTO_HEADERS,
    },
  });
}

/**
 * ✉️ Email „comanda a fost anulată de vendor” (sender: no-reply@)
 */
export async function sendOrderCancelledEmail({
  to,
  orderId,
  shortId,
  vendorName,
  cancelReason,
  cancelReasonNote,
  shippingAddress,
  userId = null,
}) {
  if (!to || !orderId) return;

  const prettyId = shortId || orderId;
  const storeName = vendorName || BRAND_NAME || "magazinul nostru";

  let reasonText = "";
  switch (cancelReason) {
    case "client_no_answer":
      reasonText = "nu am reușit să vă contactăm telefonic pentru confirmarea comenzii.";
      break;
    case "client_request":
      reasonText = "ați solicitat anularea comenzii.";
      break;
    case "stock_issue":
      reasonText = "produsele comandate nu mai sunt disponibile momentan (stoc epuizat).";
      break;
    case "address_issue":
      reasonText = "adresa de livrare este incompletă sau curierul nu poate livra la această adresă.";
      break;
    case "payment_issue":
      reasonText = "au fost probleme la procesarea plății.";
      break;
    case "other":
      reasonText = cancelReasonNote?.trim() ? cancelReasonNote.trim() : "a intervenit o situație neprevăzută.";
      break;
    default:
      reasonText = "a intervenit o situație care nu ne permite să onorăm comanda.";
  }

  const address = shippingAddress || {};
  const customerName = address.name || `${address.lastName || ""} ${address.firstName || ""}`.trim() || "client";

  const orderLink = APP_URL ? `${APP_URL}/comenzile-mele?order=${encodeURIComponent(orderId)}` : null;

  const subject = `Comanda ta #${prettyId} a fost anulată - ${BRAND_NAME}`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <h2 style="color:#111827;margin:0 0 8px;">Comanda ta a fost anulată</h2>
  <p style="color:#374151;margin:0 0 8px;">
    Bună, <strong>${customerName}</strong>,
  </p>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Comanda ta cu numărul <strong>#${prettyId}</strong> la <strong>${storeName}</strong> a fost anulată.
  </p>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    <strong>Motiv:</strong> ${reasonText}
  </p>
  <p style="color:#6b7280;margin:0 0 16px;line-height:1.5;font-size:14px;">
    Dacă ai întrebări sau dorești să refaci comanda, ne poți contacta din contul tău sau prin intermediul acestui email.
  </p>

  ${
    orderLink
      ? `<p style="text-align:center;margin:24px 0 12px;">
           <a href="${orderLink}" style="background:#ef4444;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
             Vezi detaliile comenzii
           </a>
         </p>
         <p style="color:#6b7280;font-size:13px;margin:0 0 8px;text-align:center;">
           Sau accesează linkul: <a href="${orderLink}" style="color:#ef4444;">${orderLink}</a>
         </p>`
      : ""
  }

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.
  </p>
</div>`.trim();

  const text = [
    `Bună, ${customerName},`,
    "",
    `Comanda ta #${prettyId} la ${storeName} a fost anulată.`,
    `Motiv: ${reasonText}`,
    "",
    orderLink ? `Poți vedea detaliile comenzii aici: ${orderLink}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "order_cancelled_vendor",
    userId,
    orderId,
    toName: customerName,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

const CANCEL_REASON_TEXT = {
  client_no_answer: "nu am reușit să te contactăm telefonic pentru confirmarea comenzii.",
  client_request: "ai solicitat anularea comenzii.",
  stock_issue: "produsele comandate nu mai sunt disponibile momentan (stoc epuizat).",
  address_issue: "adresa de livrare este incompletă sau curierul nu poate livra la această adresă.",
  payment_issue: "au fost probleme la procesarea plății.",
};

/** Conținutul emailului de anulare pentru o comandă fără cont (pur; datele introduse de oameni sunt escapate). */
export function guestOrderCancelledContent({ orderNumber, storeName, ownStore = false, partial = false, customerName, cancelReason = null, cancelReasonNote = null, paidOnline = false }) {
  const store = String(storeName || "").replace(/[\r\n]+/g, " ").trim() || BRAND_NAME;
  const note = cancelReason === "other" ? String(cancelReasonNote || "").trim() : "";
  const reason = CANCEL_REASON_TEXT[cancelReason] || note || null;
  const what = partial
    ? `Produsele de la ${store} din comanda ta #${orderNumber} au fost anulate. Restul comenzii rămâne neschimbat.`
    : `Comanda ta #${orderNumber} la ${store} a fost anulată.`;
  const lines = [
    what,
    reason ? `Motiv: ${reason}` : null,
    // anularea nu confirmă nicio rambursare: aceasta are emailurile ei, trimise după starea confirmată de Stripe
    paidOnline ? "Acest mesaj confirmă doar anularea, nu și returnarea unei plăți. Orice rambursare îți este comunicată separat, după ce este confirmată." : null,
  ].filter(Boolean);
  return {
    subject: `${partial ? "Produse anulate din comanda" : "Comanda"} #${orderNumber}${partial ? "" : " a fost anulată"} - ${ownStore ? store : BRAND_NAME}`,
    title: partial ? "O parte din comanda ta a fost anulată" : "Comanda ta a fost anulată",
    greeting: `Bună, ${String(customerName || "").trim() || "client"},`,
    lines,
    store,
  };
}

/*
 * Emailuri pentru comenzile de pe site-ul propriu al unui magazin (white-label): numele magazinului în antet și la
 * expeditor (aceeași adresă Artfest autorizată), fără logo și fără linkuri spre marketplace, cu mențiunea că
 * mesajul pleacă prin platforma Artfest (operatorul plății).
 */
const ownStoreFooter = (store) => `Email automat trimis pentru magazinul ${store}, prin platforma ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.`;

function ownStoreEmailHtml({ store, title, bodyHtml }) {
  return `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <p style="font-size:20px;font-weight:700;color:#111827;text-align:center;margin:0 0 20px;">${escapeEmailHtml(store)}</p>
  <div style="background:#ffffff;border-radius:14px;padding:22px;border:1px solid #e5e7eb;">
    <h2 style="color:#111827;margin:0 0 12px;">${title}</h2>
    ${bodyHtml}
  </div>
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:20px 0 0;">${escapeEmailHtml(ownStoreFooter(store))}</p>
</div>`.trim();
}

/** Expeditorul afișat: numele magazinului, aceeași adresă autorizată. */
function ownStoreFrom(store) {
  const fromAddress = SENDERS.noreply.user;
  return fromAddress ? { from: `"${String(store).replace(/["\\<>]/g, "")}" <${fromAddress}>` } : {};
}

/** Brandul primit de la buyerBrand(): { ownStore, storeName }; orice altceva = Artfest. */
const ownStoreOf = (brand) => (brand?.ownStore && String(brand.storeName || "").trim() ? String(brand.storeName).trim() : null);

/**
 * ✉️ Anularea unei comenzi plasate FĂRĂ CONT, o singură dată per `cancelKey` (id fix în EmailLog). Comanda de pe
 * site-ul propriu păstrează identitatea magazinului: numele lui, fără logo și fără linkuri spre marketplace.
 */
export async function sendGuestOrderCancelledEmail({ to, order, cancelKey, ownStore = false, ...details }) {
  if (!to || !order || !cancelKey) return null;

  const content = guestOrderCancelledContent({ ...details, ownStore, orderNumber: order.orderNumber || order.id });
  const bodyHtml = [content.greeting, ...content.lines]
    .map((line) => `<p style="color:#374151;margin:0 0 12px;line-height:1.6;white-space:pre-line;">${escapeEmailHtml(line)}</p>`)
    .join("\n");

  // marketplace: același link de urmărire fără cont ca în emailul „predat curierului”
  const orderToken = !ownStore && APP_URL ? createGuestOrderAccessToken({ orderId: order.id, expiresAt: order.guestAccessExpiresAt }) : null;
  const orderLink = orderToken ? `${APP_URL}/comanda-guest/${encodeURIComponent(order.id)}?orderToken=${encodeURIComponent(orderToken)}` : null;
  const footer = ownStoreFooter(content.store);
  const html = ownStore
    ? ownStoreEmailHtml({ store: content.store, title: content.title, bodyHtml })
    : paymentEmailShell({ title: content.title, bodyHtml, orderLink, buttonLabel: "Vezi comanda" });

  const logId = `order-cancelled-guest-${cancelKey}`;
  const log = { userId: null, toEmail: to, toName: details.customerName || null, senderKey: "noreply", template: "order_cancelled_guest", subject: content.subject, orderId: order.id };
  if (!(await claimEmailOnce({ id: logId, ...log }))) return null;

  return sendMailLogged({
    ...log,
    to,
    logId,
    idempotencyKey: logId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      // numele magazinului la expeditor, aceeași adresă autorizată
      ...(ownStore ? ownStoreFrom(content.store) : {}),
      to,
      subject: content.subject,
      html,
      text: [content.greeting, "", ...content.lines, orderLink ? `Vezi comanda: ${orderLink}` : "", ownStore ? footer : ""].filter((l, i) => l || i === 1).join("\n"),
      headers: AUTO_HEADERS,
    },
  });
}

/**
 * ✉️ Email „comanda a fost anulată de CLIENT” (sender: no-reply@)
 */
export async function sendOrderCancelledByUserEmail({ to, order, userId = null }) {
  if (!to || !order) return;

  const prettyId = order.shortId || order.id;
  const address = order.shippingAddress || {};

  const customerName = address.name || `${address.lastName || ""} ${address.firstName || ""}`.trim() || "client";

  const currency = order.currency || "RON";
  const subtotal = formatMoney(order.subtotal || 0, currency);
  const shippingTotal = formatMoney(order.shippingTotal || 0, currency);
  const total = formatMoney(order.total || 0, currency);

  const orderLink = APP_URL ? `${APP_URL}/comenzile-mele?order=${encodeURIComponent(order.id)}` : null;

  const subject = `Ai anulat comanda #${prettyId} - ${BRAND_NAME}`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <h2 style="color:#111827;margin:0 0 8px;">Ai anulat o comandă</h2>
  <p style="color:#374151;margin:0 0 8px;">
    Bună, <strong>${customerName}</strong>,
  </p>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Comanda ta cu numărul <strong>#${prettyId}</strong> pe <strong>${BRAND_NAME}</strong> a fost anulată din contul tău.
  </p>

  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    <strong>Rezumat:</strong><br>
    Subtotal: ${subtotal}<br>
    Transport: ${shippingTotal}<br>
    Total: ${total}
  </p>

  ${
    orderLink
      ? `<p style="text-align:center;margin:24px 0 12px;">
           <a href="${orderLink}" style="background:#4b5563;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
             Vezi istoricul comenzilor
           </a>
         </p>
         <p style="color:#6b7280;font-size:13px;margin:0 0 8px;text-align:center;">
           Sau accesează linkul: <a href="${orderLink}" style="color:#4b5563;">${orderLink}</a>
         </p>`
      : ""
  }

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.
  </p>
</div>`.trim();

  const text = [
    `Bună, ${customerName},`,
    "",
    `Ai anulat comanda #${prettyId} pe ${BRAND_NAME}.`,
    `Subtotal: ${subtotal}`,
    `Transport: ${shippingTotal}`,
    `Total: ${total}`,
    "",
    orderLink ? `Poți vedea istoricul comenzilor aici: ${orderLink}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "order_cancelled_user",
    userId,
    orderId: order.id,
    toName: customerName,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   RETRAGERE DIN CONTRACT (Returns v2 §4.3) - funcția online
   Confirmare pe suport durabil către Client + notificare Vânzător.
============================================================ */

function formatWithdrawalDateTime(value) {
  try {
    return new Intl.DateTimeFormat("ro-RO", {
      dateStyle: "long",
      timeStyle: "medium",
      timeZone: "Europe/Bucharest",
    }).format(new Date(value));
  } catch {
    return String(value || "");
  }
}

export async function sendWithdrawalConfirmationEmail({
  to,
  clientName,
  orderNumber,
  declarationText,
  submittedAt,
  userId = null,
  orderId = null,
}) {
  if (!to) return;

  const when = formatWithdrawalDateTime(submittedAt);
  const subject = `Confirmare primire retragere din contract - comanda #${orderNumber} - ${BRAND_NAME}`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <h2 style="color:#111827;margin:0 0 8px;">Am primit declarația ta de retragere</h2>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Bună, <strong>${escapeEmailHtml(clientName)}</strong>,
  </p>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Confirmăm primirea declarației de retragere din contract pentru comanda
    <strong>#${escapeEmailHtml(orderNumber)}</strong>.
    Data și ora transmiterii: <strong>${escapeEmailHtml(when)}</strong>.
  </p>

  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin:0 0 16px;">
    <p style="color:#6b7280;font-size:13px;margin:0 0 6px;">Conținutul declarației:</p>
    <p style="color:#111827;margin:0;line-height:1.5;white-space:pre-line;">${escapeEmailHtml(declarationText)}</p>
  </div>

  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Declarația a fost transmisă Vânzătorului. Pașii următori (returnarea produselor și rambursarea)
    se desfășoară conform Politicii de retur ${BRAND_NAME}. Păstrează acest email ca dovadă a transmiterii.
  </p>

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.
  </p>
</div>`.trim();

  const text = [
    `Bună, ${clientName},`,
    "",
    `Confirmăm primirea declarației de retragere din contract pentru comanda #${orderNumber}.`,
    `Data și ora transmiterii: ${when}`,
    "",
    "Conținutul declarației:",
    declarationText,
    "",
    `Declarația a fost transmisă Vânzătorului. Pașii următori se desfășoară conform Politicii de retur ${BRAND_NAME}. Păstrează acest email ca dovadă a transmiterii.`,
  ].join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "withdrawal_confirmation",
    userId,
    orderId,
    toName: clientName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

export async function sendWithdrawalForwardedToVendorEmail({
  to,
  vendorName,
  clientName,
  contactEmail,
  orderNumber,
  declarationText,
  submittedAt,
  orderId = null,
}) {
  if (!to) return;

  const when = formatWithdrawalDateTime(submittedAt);
  const subject = `Declarație de retragere din contract - comanda #${orderNumber} - ${BRAND_NAME}`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <h2 style="color:#111827;margin:0 0 8px;">Declarație de retragere din contract</h2>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Bună, <strong>${escapeEmailHtml(vendorName || "vânzător")}</strong>,
  </p>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Clientul <strong>${escapeEmailHtml(clientName)}</strong> (${escapeEmailHtml(contactEmail)}) a transmis, prin funcția online
    de retragere ${BRAND_NAME}, o declarație de retragere din contract pentru comanda
    <strong>#${escapeEmailHtml(orderNumber)}</strong>, la data de <strong>${escapeEmailHtml(when)}</strong>.
  </p>

  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin:0 0 16px;">
    <p style="color:#111827;margin:0;line-height:1.5;white-space:pre-line;">${escapeEmailHtml(declarationText)}</p>
  </div>

  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Te rugăm să procesezi retragerea conform obligațiilor tale legale de Vânzător și Politicii de retur ${BRAND_NAME}
    (inclusiv, atunci când este cazul, evaluarea excepțiilor legale de la dreptul de retragere).
  </p>

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>`.trim();

  const text = [
    `Bună, ${vendorName || "vânzător"},`,
    "",
    `Clientul ${clientName} (${contactEmail}) a transmis o declarație de retragere din contract pentru comanda #${orderNumber}, la data de ${when}.`,
    "",
    declarationText,
    "",
    "Te rugăm să procesezi retragerea conform obligațiilor tale legale și Politicii de retur.",
  ].join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "withdrawal_forwarded_vendor",
    orderId,
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   RETURURI (ReturnRequest) - emailuri tranzacționale
   - vânzător: cerere nouă (fără adresa clientului, fără adresa de retur);
   - client (cont sau guest): cerere primită + schimbare de status.
   Adresa de retur apare DOAR după acceptare (textul vine din mesajul
   vânzătorului, construit în returnRequestService.js).
============================================================ */

function returnItemsHtml(items = []) {
  if (!items.length) return "";

  return `
  <ul style="color:#374151;margin:0 0 16px;padding-left:20px;line-height:1.6;">
    ${items
      .map((i) => `<li>${escapeEmailHtml(i.title)} × ${escapeEmailHtml(String(i.qty))}</li>`)
      .join("")}
  </ul>`;
}

function returnEmailLayout({ title, paragraphs = [], itemsHtml = "", boxText = "", cta = null }) {
  const ctaUrl = cta?.url ? absolutePolicyUrl(cta.url) : "";

  return `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;border:0;">
  </div>
  <h2 style="color:#111827;margin:0 0 12px;">${escapeEmailHtml(title)}</h2>
  ${paragraphs
    .map((p) => `<p style="color:#374151;margin:0 0 12px;line-height:1.5;">${p}</p>`)
    .join("")}
  ${itemsHtml}
  ${
    boxText
      ? `<div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin:0 0 16px;">
    <p style="color:#111827;margin:0;line-height:1.5;white-space:pre-line;">${escapeEmailHtml(boxText)}</p>
  </div>`
      : ""
  }
  ${
    ctaUrl
      ? `<p style="text-align:center;margin:20px 0;">
    <a href="${escapeEmailHtml(ctaUrl)}" style="display:inline-block;background:#8b5cf6;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;">${escapeEmailHtml(cta.label)}</a>
  </p>`
      : ""
  }
  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>`.trim();
}

function sendReturnEmail({ to, subject, template, orderId, toName, userId = null, html, text, idempotencyKey = null }) {
  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template,
    orderId,
    userId,
    toName: toName || null,
    idempotencyKey,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

export async function sendVendorReturnRequestedEmail({
  to,
  vendorName,
  orderNumber,
  items = [],
  reasonLabel,
  reasonKindLabel,
  link,
  orderId = null,
  // reminder trimis de jobs/returnVendorReminderJob.js (cerere fără răspuns 48h)
  reminder = false,
}) {
  if (!to) return;

  const subject = reminder
    ? `Reminder: ai o cerere de retur fără răspuns pe ${BRAND_NAME}`
    : `Ai primit o cerere de retur pe ${BRAND_NAME}`;

  const html = returnEmailLayout({
    title: reminder ? "Cerere de retur fără răspuns" : "Cerere de retur nouă",
    paragraphs: [
      `Bună, <strong>${escapeEmailHtml(vendorName || "vânzător")}</strong>,`,
      reminder
        ? `Clientul așteaptă de peste 48 de ore răspunsul tău la cererea de retur pentru comanda <strong>#${escapeEmailHtml(orderNumber)}</strong>.`
        : `Un client a trimis o cerere de retur pentru comanda <strong>#${escapeEmailHtml(orderNumber)}</strong>.`,
      `Motiv: <strong>${escapeEmailHtml(reasonKindLabel ? `${reasonKindLabel} - ` : "")}${escapeEmailHtml(reasonLabel)}</strong>`,
      "Produse:",
    ],
    itemsHtml: returnItemsHtml(items),
    boxText:
      "Intră în Artfest pentru a accepta returul, a cere informații suplimentare sau a-l respinge. Clientul nu va expedia produsul până nu accepți cererea.",
    cta: { label: "Vezi cererea de retur", url: link },
  });

  const text = [
    `Bună, ${vendorName || "vânzător"},`,
    "",
    `Un client a trimis o cerere de retur pentru comanda #${orderNumber}.`,
    `Motiv: ${reasonKindLabel ? `${reasonKindLabel} - ` : ""}${reasonLabel}`,
    "",
    "Produse:",
    ...items.map((i) => `- ${i.title} × ${i.qty}`),
    "",
    "Intră în Artfest pentru a accepta returul, a cere informații suplimentare sau a-l respinge.",
    `Vezi cererea de retur: ${absolutePolicyUrl(link)}`,
  ].join("\n");

  return sendReturnEmail({
    to,
    subject,
    template: reminder ? "return_reminder_vendor" : "return_requested_vendor",
    orderId,
    toName: vendorName,
    html,
    text,
  });
}

export async function sendReturnRequestReceivedEmail({
  to,
  clientName,
  orderNumber,
  items = [],
  link,
  orderId = null,
  userId = null,
}) {
  if (!to) return;

  const subject = `Am primit cererea ta de retur - comanda #${orderNumber}`;

  const html = returnEmailLayout({
    title: "Cererea ta de retur a fost trimisă",
    paragraphs: [
      `Bună${clientName ? `, <strong>${escapeEmailHtml(clientName)}</strong>` : ""},`,
      `Am transmis vânzătorului cererea ta de retur pentru comanda <strong>#${escapeEmailHtml(orderNumber)}</strong>.`,
    ],
    itemsHtml: returnItemsHtml(items),
    boxText:
      "Așteaptă răspunsul vânzătorului înainte să expediezi produsul. Îți vom scrie imediat ce cererea este acceptată, împreună cu instrucțiunile de retur.",
    cta: link ? { label: "Urmărește cererea de retur", url: link } : null,
  });

  const text = [
    `Am transmis vânzătorului cererea ta de retur pentru comanda #${orderNumber}.`,
    ...items.map((i) => `- ${i.title} × ${i.qty}`),
    "",
    "Așteaptă răspunsul vânzătorului înainte să expediezi produsul.",
    link ? `Urmărește cererea: ${absolutePolicyUrl(link)}` : "",
  ].join("\n");

  return sendReturnEmail({
    to,
    subject,
    template: "return_received_client",
    orderId,
    userId,
    toName: clientName,
    html,
    text,
  });
}

const RETURN_STATUS_EMAIL = {
  APPROVED: {
    subject: "Returul a fost acceptat",
    lead: "Returul a fost acceptat. Acum poți pregăti produsul pentru expediere folosind instrucțiunile de mai jos.",
  },
  IN_REVIEW: {
    subject: "Vânzătorul are nevoie de informații pentru retur",
    lead: "Vânzătorul are nevoie de informații suplimentare. Te rugăm să nu expediezi încă produsul - răspunde mai întâi la întrebare.",
  },
  REJECTED: {
    subject: "Cererea de retur a fost respinsă",
    lead: "Vânzătorul a respins cererea de retur. Motivul este mai jos; dacă nu ești de acord, poți răspunde în conversație sau contacta echipa Artfest.",
  },
  CLOSED: {
    subject: "Vânzătorul a primit produsul returnat",
    lead: "Vânzătorul a confirmat primirea produsului. Rambursarea se procesează separat.",
  },
  // AWB de retur anulat (confirmat de curier) - nu e un status al cererii
  PICKUP_CANCELLED: {
    subject: "Ridicarea coletului de retur a fost anulată",
    lead: "Ridicarea prin curier a coletului de retur a fost anulată. Nu preda coletul cu eticheta primită anterior - nu mai este valabilă. Te anunțăm când ridicarea este comandată din nou.",
  },
  // setate doar din Admin
  PICKUP_REQUESTED: {
    subject: "Ridicarea coletului de retur a fost comandată",
    lead: "Returul a fost acceptat, iar ridicarea prin curier a fost comandată. Pregătește coletul și eticheta de retur; curierul te va contacta pentru ridicare.",
  },
  NEW: {
    subject: "Cererea de retur a fost redeschisă",
    lead: "Cererea ta de retur a fost redeschisă și așteaptă răspunsul vânzătorului. Te rugăm să nu expediezi încă produsul.",
  },
};

export async function sendReturnStatusEmail({
  to,
  clientName,
  orderNumber,
  status,
  messageBody = "",
  link,
  orderId = null,
  userId = null,
  // notificările persistente de retur: cheie stabilă per AWB + tip (returnNotices.js)
  idempotencyKey = null,
}) {
  const info = RETURN_STATUS_EMAIL[status];
  if (!to || !info) return;

  const subject = `${info.subject} - comanda #${orderNumber}`;

  const html = returnEmailLayout({
    title: info.subject,
    paragraphs: [
      `Bună${clientName ? `, <strong>${escapeEmailHtml(clientName)}</strong>` : ""},`,
      escapeEmailHtml(info.lead),
    ],
    boxText: messageBody,
    cta: link ? { label: "Vezi cererea de retur", url: link } : null,
  });

  const text = [info.lead, "", messageBody, "", link ? `Vezi cererea: ${absolutePolicyUrl(link)}` : ""].join(
    "\n"
  );

  return sendReturnEmail({
    to,
    subject,
    template: `return_status_${String(status).toLowerCase()}`,
    orderId,
    userId,
    toName: clientName,
    html,
    text,
    idempotencyKey,
  });
}

/* ============================================================
   ACTUALIZARE DOCUMENTE JURIDICE - cerere de reacceptare
   Email TRANZACȚIONAL / LEGAL (nu marketing): nu depinde de opt-in-ul de
   marketing și nu conține link de dezabonare de marketing.
============================================================ */

function absolutePolicyUrl(url) {
  const value = String(url || "").trim();

  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;

  return APP_URL ? `${APP_URL}${value.startsWith("/") ? "" : "/"}${value}` : value;
}

export async function sendPolicyUpdateEmail({
  to,
  name = "",
  subject,
  body = "",
  documents = [],
  link = "",
  campaignKey,
  userId = null,
}) {
  if (!to) return;

  const safeSubject = String(subject || "Actualizare documente legale").trim();
  const greetingName = String(name || "").trim();
  const ctaLink = absolutePolicyUrl(link);

  const docLines = documents.map((doc) => {
    const url = absolutePolicyUrl(doc.url);
    const version = doc.version ? ` (versiunea ${doc.version})` : "";
    const deadline = doc.deadlineAt
      ? ` - de acceptat până la ${new Date(doc.deadlineAt).toLocaleDateString("ro-RO")}`
      : "";

    // opțional (preaviz): versiunea în vigoare, data intrării în vigoare,
    // rezumatul modificărilor - afișate DOAR dacă sunt furnizate
    const details = [
      doc.currentVersion ? `versiunea în vigoare: ${doc.currentVersion}` : "",
      doc.effectiveAt
        ? `intră în vigoare la ${new Date(doc.effectiveAt).toLocaleDateString("ro-RO", { timeZone: "Europe/Bucharest" })}`
        : "",
    ].filter(Boolean);
    const changeSummary = String(doc.changeSummary || "").trim();
    return { title: String(doc.title || ""), version, deadline, url, details, changeSummary };
  });

  const paragraphs = String(body || "")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <h2 style="color:#111827;margin:0 0 8px;">${escapeEmailHtml(safeSubject)}</h2>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Bună${greetingName ? `, <strong>${escapeEmailHtml(greetingName)}</strong>` : ""},
  </p>

  ${paragraphs
    .map(
      (p) =>
        `<p style="color:#374151;margin:0 0 12px;line-height:1.5;">${escapeEmailHtml(p).replace(/\n/g, "<br>")}</p>`
    )
    .join("\n  ")}

  ${
    docLines.length
      ? `<div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin:0 0 16px;">
    <p style="color:#6b7280;font-size:13px;margin:0 0 6px;">Documente actualizate:</p>
    <ul style="margin:0;padding-left:18px;color:#111827;line-height:1.6;">
      ${docLines
        .map(
          (d) =>
            `<li>${
              d.url
                ? `<a href="${escapeEmailHtml(d.url)}" style="color:#4b5563;">${escapeEmailHtml(d.title)}</a>`
                : escapeEmailHtml(d.title)
            }${escapeEmailHtml(d.version)}${escapeEmailHtml(d.deadline)}${
              d.details.length
                ? `<br><span style="color:#6b7280;font-size:13px;">${escapeEmailHtml(d.details.join(" · "))}</span>`
                : ""
            }${
              d.changeSummary
                ? `<br><span style="color:#374151;font-size:13px;">${escapeEmailHtml(d.changeSummary)}</span>`
                : ""
            }</li>`
        )
        .join("")}
    </ul>
  </div>`
      : ""
  }

  ${
    ctaLink
      ? `<p style="text-align:center;margin:24px 0 12px;">
    <a href="${escapeEmailHtml(ctaLink)}" style="background:#4b5563;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
      Consultă și acceptă documentele
    </a>
  </p>`
      : ""
  }

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acesta este un mesaj tranzacțional legat de contul tău ${BRAND_NAME} (informare privind documente juridice), nu un email de marketing.
  </p>
</div>`.trim();

  const text = [
    greetingName ? `Bună, ${greetingName},` : "Bună,",
    "",
    ...paragraphs.flatMap((p) => [p, ""]),
    ...(docLines.length ? ["Documente actualizate:"] : []),
    ...docLines.flatMap((d) => [
      `- ${d.title}${d.version}${d.deadline}${d.url ? ` - ${d.url}` : ""}`,
      ...(d.details.length ? [`  (${d.details.join("; ")})`] : []),
      ...(d.changeSummary ? [`  ${d.changeSummary}`] : []),
    ]),
    ...(ctaLink ? ["", `Consultă și acceptă documentele: ${ctaLink}`] : []),
  ].join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject: safeSubject,
    template: `policy_update:${campaignKey}`,
    userId,
    toName: greetingName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject: safeSubject,
      html,
      text,
      // tranzacțional: fără "Precedence: bulk" și fără List-Unsubscribe de marketing
      headers: { "Auto-Submitted": "auto-generated" },
    },
  });
}

/* ============================================================
   LEGAL: PREAVIZ (înainte de intrarea în vigoare) și
   NOTIFICARE DE ACTUALIZARE (după activare) - tranzacțional
   ------------------------------------------------------------
   Un singur email AGREGAT per destinatar, cu toate documentele
   relevante rolului său. Preavizul NU cere acceptare; notificarea
   de actualizare menționează acceptarea DOAR pentru documentele cu
   reacceptare efectiv cerută (doc.reacceptanceRequired === true).
============================================================ */

const LEGAL_NOTICE_SIGNATURE_EMAIL = "support@artfest.ro";

export function formatLegalNoticeDate(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("ro-RO", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Europe/Bucharest",
  });
}

/*
 * Conținut pe AUDIENȚĂ (rolul destinatarului): subiect + introducere.
 * Documentele și rezumatul vin deja filtrate pe rol din legalNoticeService.
 */
const LEGAL_NOTICE_COPY = {
  USER: {
    noticeSubject: (date) => `Actualizare documente ${BRAND_NAME} – intrare în vigoare la ${date}`,
    updateSubject: () => `Documentele ${BRAND_NAME} actualizate au intrat în vigoare`,
    noticeIntro: `Dorim să te informăm că am actualizat documentele care se aplică atunci când folosești platforma ${BRAND_NAME} pentru a descoperi și cumpăra produse.`,
    updateIntro: `Documentele ${BRAND_NAME} pe care le folosești ca și client au fost actualizate`,
    ctaKey: "tos",
  },
  VENDOR: {
    noticeSubject: (date) => `Actualizare Termeni și condiții pentru vânzători – ${date}`,
    updateSubject: () => "Noii Termeni pentru vânzători au intrat în vigoare",
    noticeIntro: `Dorim să te informăm că am actualizat documentele care reglementează activitatea ta de vânzător pe ${BRAND_NAME}: Acordul Marketplace pentru Vânzători, anexele sale și documentele generale ale platformei.`,
    updateIntro: `Documentele care reglementează activitatea ta de vânzător pe ${BRAND_NAME} au fost actualizate`,
    noticeExtra:
      "Te rugăm să parcurgi în special regulile comerciale și operaționale care se aplică magazinului tău.",
    ctaKey: "vendor_terms",
  },
  INFLUENCER: {
    noticeSubject: (date) => `Actualizare documente aplicabile colaborării ${BRAND_NAME} – ${date}`,
    updateSubject: () => `Documentele actualizate pentru colaborarea cu ${BRAND_NAME} au intrat în vigoare`,
    noticeIntro: `Dorim să te informăm că am actualizat documentele generale ale platformei ${BRAND_NAME} care se aplică și colaborării tale cu noi.`,
    updateIntro: `Documentele aplicabile colaborării tale cu ${BRAND_NAME} au fost actualizate`,
    ctaKey: "tos",
  },
};

function legalNoticeSubject(kind, documents, effectiveLabel, audience = null) {
  const copy = LEGAL_NOTICE_COPY[audience];
  if (copy) {
    return kind === "update" ? copy.updateSubject() : copy.noticeSubject(effectiveLabel);
  }

  const hasTos = documents.some((d) => d.key === "tos");
  const single = documents.length === 1 ? documents[0] : null;

  if (kind === "update") {
    if (hasTos) return `Noii Termeni și Condiții ${BRAND_NAME} au intrat în vigoare`;
    if (single) return `${single.title} ${BRAND_NAME} – noua versiune a intrat în vigoare`;
    return `Documentele legale ${BRAND_NAME} actualizate au intrat în vigoare`;
  }

  const what = hasTos ? "Termeni și Condiții" : single ? single.title : "documente legale";
  return `Actualizare ${what} ${BRAND_NAME} – intrare în vigoare la ${effectiveLabel}`;
}

/**
 * Construiește emailul (fără trimitere) - folosit și pentru preview în Admin.
 *
 * documents: [{ key, title, version, currentVersion, url, currentUrl,
 *               effectiveAt, changeSummary, reacceptanceRequired }]
 * kind: "notice" (preaviz) | "update" (după activare)
 * audience: "USER" | "VENDOR" | "INFLUENCER" - tonul și subiectul emailului
 *   (fără audience: textul general, compatibil cu apelurile vechi)
 * acceptLink: zona din cont unde se acceptă (doar update cu reacceptare)
 */
export function buildLegalNoticeEmail({
  kind = "notice",
  audience = null,
  name = "",
  documents = [],
  acceptLink = "",
}) {
  const copy = LEGAL_NOTICE_COPY[audience] || null;
  const docs = documents.map((doc) => ({
    key: String(doc.key || ""),
    title: String(doc.title || ""),
    version: String(doc.version || ""),
    currentVersion: doc.currentVersion ? String(doc.currentVersion) : "",
    url: absolutePolicyUrl(doc.url),
    currentUrl: absolutePolicyUrl(doc.currentUrl),
    effectiveLabel: formatLegalNoticeDate(doc.effectiveAt),
    changeSummary: String(doc.changeSummary || "").trim(),
    reacceptanceRequired: doc.reacceptanceRequired === true,
  }));

  const effectiveLabel = docs.find((d) => d.effectiveLabel)?.effectiveLabel || "";
  const subject = legalNoticeSubject(kind, docs, effectiveLabel, audience);
  const greeting = String(name || "").trim() ? `Bună, ${String(name).trim()},` : "Bună,";
  const primary =
    docs.find((d) => d.key === (copy?.ctaKey || "tos")) || docs.find((d) => d.key === "tos") || docs[0] || null;
  const mustAccept = kind === "update" && docs.some((d) => d.reacceptanceRequired);
  const acceptUrl = mustAccept ? absolutePolicyUrl(acceptLink) : "";
  const since = effectiveLabel ? `, începând cu data de ${effectiveLabel}` : "";

  const intro =
    kind === "update"
      ? [
          copy
            ? `${copy.updateIntro}. Versiunile noi sunt acum în vigoare${since}.`
            : `Versiunile actualizate ale documentelor legale ${BRAND_NAME} de mai jos sunt acum în vigoare${since}.`,
        ]
      : [
          copy
            ? copy.noticeIntro
            : `Dorim să te informăm că am actualizat documentele legale aplicabile utilizării platformei ${BRAND_NAME}.`,
          `Noile versiuni vor intra în vigoare la data de ${effectiveLabel}.`,
          "Până la această dată, versiunile actuale rămân în vigoare.",
          ...(copy?.noticeExtra ? [copy.noticeExtra] : []),
        ];

  const outro =
    kind === "update"
      ? mustAccept
        ? [
            "Pentru documentele marcate mai sus, va trebui să accepți versiunea nouă. Poți face acest lucru din contul tău.",
          ]
        : []
      : ["Îți recomandăm să consulți documentul actualizat înainte de data intrării în vigoare."];

  const ctaLabel = kind === "update" ? "Vezi documentul în vigoare" : "Vezi versiunea actualizată";
  const ctaUrl = primary?.url || "";

  const p = (text) =>
    `<p style="color:#374151;margin:0 0 12px;line-height:1.5;">${escapeEmailHtml(text)}</p>`;

  const link = (href, label) =>
    href ? `<a href="${escapeEmailHtml(href)}" style="color:#4b5563;">${escapeEmailHtml(label)}</a>` : "";

  const docItem = (d) => {
    const links =
      kind === "update"
        ? [link(d.url, `versiunea ${d.version} (în vigoare)`)]
        : [
            link(d.currentUrl, `versiunea în vigoare${d.currentVersion ? ` (${d.currentVersion})` : ""}`),
            link(d.url, `versiunea actualizată (${d.version})`),
          ];
    const accept =
      kind === "update" && d.reacceptanceRequired
        ? `<br><span style="color:#92400e;font-size:13px;">Necesită acceptarea versiunii noi.</span>`
        : "";
    const when = d.effectiveLabel
      ? `<br><span style="color:#6b7280;font-size:13px;">${
          kind === "update" ? "În vigoare din" : "Intră în vigoare la"
        } ${escapeEmailHtml(d.effectiveLabel)}</span>`
      : "";

    return `<li style="margin:0 0 8px;"><strong>${escapeEmailHtml(d.title)}</strong><br>${links
      .filter(Boolean)
      .join(" · ")}${when}${accept}</li>`;
  };

  const summaries = docs.filter((d) => d.changeSummary);

  const summaryBlock = summaries.length
    ? `<div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin:0 0 16px;">
    <p style="color:#111827;font-weight:600;margin:0 0 6px;">Principalele modificări</p>
    ${summaries
      .map(
        (d) =>
          `<p style="color:#374151;margin:0 0 8px;line-height:1.5;"><strong>${escapeEmailHtml(
            d.title
          )}:</strong> ${escapeEmailHtml(d.changeSummary).split("\n").join("<br>")}</p>`
      )
      .join("\n    ")}
  </div>`
    : "";

  const ctaBlock = ctaUrl
    ? `<p style="text-align:center;margin:20px 0;">
    <a href="${escapeEmailHtml(ctaUrl)}" style="background:#111827;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block;font-weight:600;">${ctaLabel}</a>
  </p>`
    : "";

  const acceptBlock = acceptUrl
    ? `<p style="text-align:center;margin:12px 0 20px;"><a href="${escapeEmailHtml(
        acceptUrl
      )}" style="color:#111827;font-weight:600;">Mergi în cont pentru acceptare</a></p>`
    : "";

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <h2 style="color:#111827;margin:0 0 8px;">${escapeEmailHtml(subject)}</h2>
  ${p(greeting)}
  ${intro.map(p).join("\n  ")}
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin:0 0 16px;">
    <p style="color:#6b7280;font-size:13px;margin:0 0 6px;">${
      kind === "update" ? "Documente în vigoare:" : "Poți consulta:"
    }</p>
    <ul style="margin:0;padding-left:18px;color:#111827;line-height:1.6;">
      ${docs.map(docItem).join("\n      ")}
    </ul>
  </div>
  ${summaryBlock}
  ${ctaBlock}
  ${outro.map(p).join("\n  ")}
  ${acceptBlock}
  <p style="color:#374151;margin:16px 0 0;line-height:1.5;">Echipa ${BRAND_NAME}<br>${LEGAL_NOTICE_SIGNATURE_EMAIL}</p>
  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acesta este un mesaj tranzacțional legat de contul tău ${BRAND_NAME} (informare privind documente juridice), nu un email de marketing.
  </p>
</div>`.trim();

  const text = [
    greeting,
    "",
    ...intro.flatMap((line) => [line, ""]),
    kind === "update" ? "Documente în vigoare:" : "Poți consulta:",
    ...docs.flatMap((d) =>
      kind === "update"
        ? [
            `- ${d.title}, versiunea ${d.version} (în vigoare): ${d.url}${
              d.reacceptanceRequired ? " - necesită acceptarea versiunii noi" : ""
            }`,
          ]
        : [
            `- ${d.title}`,
            ...(d.currentUrl
              ? [`  versiunea în vigoare${d.currentVersion ? ` (${d.currentVersion})` : ""}: ${d.currentUrl}`]
              : []),
            ...(d.url ? [`  versiunea actualizată (${d.version}): ${d.url}`] : []),
            ...(d.effectiveLabel ? [`  intră în vigoare la ${d.effectiveLabel}`] : []),
          ]
    ),
    ...(summaries.length
      ? ["", "Principalele modificări:", ...summaries.map((d) => `- ${d.title}: ${d.changeSummary}`)]
      : []),
    ...(ctaUrl ? ["", `${ctaLabel}: ${ctaUrl}`] : []),
    ...(outro.length ? ["", ...outro] : []),
    ...(acceptUrl ? [`Acceptare: ${acceptUrl}`] : []),
    "",
    `Echipa ${BRAND_NAME}`,
    LEGAL_NOTICE_SIGNATURE_EMAIL,
  ].join("\n");

  return { subject, html, text };
}

export function legalNoticeTemplate(campaignKey) {
  return `legal_notice:${campaignKey}`;
}

/**
 * Trimite emailul (preaviz / actualizare) și îl loghează în EmailLog cu
 * template = legal_notice:<campaignKey> (status SENT / FAILED + eroare).
 * Aruncă la eșec (apelantul numără eșecurile).
 */
export async function sendLegalNoticeEmail({
  to,
  name = "",
  kind = "notice",
  audience = null,
  documents = [],
  acceptLink = "",
  campaignKey,
  userId = null,
}) {
  if (!to) return;

  // același builder ca preview-ul din Admin (preview = conținutul trimis)
  const { subject, html, text } = buildLegalNoticeEmail({ kind, audience, name, documents, acceptLink });
  const greetingName = String(name || "").trim();

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: legalNoticeTemplate(campaignKey),
    userId,
    toName: greetingName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      // tranzacțional: fără "Precedence: bulk" și fără List-Unsubscribe de marketing
      headers: { "Auto-Submitted": "auto-generated" },
    },
  });
}

/* ============================================================
   SECURITY (sender: no-reply@)
============================================================ */
export async function sendPasswordStaleReminderEmail({ to, passwordAgeDays, maxPasswordAgeDays, userId = null }) {
  if (!to) return;

  const { html, text, subject } = await withLogo(passwordStaleReminderEmailTemplate, {
    passwordAgeDays,
    maxPasswordAgeDays,
    link: APP_URL || undefined,
  });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "password_stale_reminder",
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

export async function sendSuspiciousLoginWarningEmail({ to, userId = null }) {
  if (!to) return;

  const { html, text, subject } = await withLogo(suspiciousLoginWarningEmailTemplate, {
    link: APP_URL || undefined,
  });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "suspicious_login_warning",
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   VENDOR FOLLOW-UP (sender: no-reply@)
============================================================ */
export async function sendVendorFollowUpReminderEmail({ to, contactName, followUpAt, threadLink, userId = null }) {
  if (!to) return;

  const fullLink = threadLink && APP_URL ? `${APP_URL.replace(/\/+$/, "")}${threadLink}` : undefined;

  const { html, text, subject } = await withLogo(vendorFollowUpReminderEmailTemplate, {
    contactName,
    followUpAt,
    link: fullLink,
  });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "vendor_followup_reminder",
    userId,
    toName: contactName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   INVOICE (sender: admin@)
============================================================ */
export async function sendInvoiceIssuedEmail({
  to,
  orderId = null,
  invoiceNumber,
  totalGross,
  currency = "RON",
  invoiceFrontendPath,
  userId = null,
}) {
  if (!to) return;

  let order = null;

  if (orderId) {
    order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, orderNumber: true },
    });
  }

  const totalLabel = formatMoney(totalGross || 0, currency);

  const baseUrl = APP_URL ? APP_URL.replace(/\/+$/, "") : null;

  const link =
    baseUrl && invoiceFrontendPath
      ? `${baseUrl}${invoiceFrontendPath}`
      : baseUrl && orderId
        ? `${baseUrl}/comenzile-mele?order=${encodeURIComponent(orderId)}`
        : baseUrl || undefined;

  const { html, text, subject } = await withLogo(invoiceIssuedEmailTemplate, {
    orderId,
    orderNumber: order?.orderNumber || null,
    invoiceNumber,
    totalLabel,
    link,
  });

  return sendMailLogged({
    senderKey: "admin",
    to,
    subject,
    template: "invoice_issued",
    userId,
    orderId: orderId || null,
    mailOptions: {
      ...senderEnvelope("admin"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   SHIPMENT PICKUP (sender: no-reply@)
============================================================ */
/*
 * Conținutul emailului „Comanda ta a fost predată curierului” (pur, fără DB).
 * Fiecare linie apare DOAR dacă există valoarea: fără „undefined” / „null” /
 * „-”, fără buton sau link gol și fără „Urmărește coletul” fără tracking -
 * important pentru expedierea fără integrare (AWB / tracking opționale).
 * courierName e text liber introdus de vendor -> escapat (escapeEmailHtml,
 * definit mai jos în fișier). shippedAt se
 * afișează ca dată în Europe/Bucharest.
 */
function cleanEmailValue(value) {
  if (value == null) return "";
  const s = String(value).trim();
  return s === "undefined" || s === "null" ? "" : s;
}

// http(s) valid sau nimic (fără buton / link gol sau neclickabil)
function safeEmailUrl(value) {
  const raw = cleanEmailValue(value);
  if (!raw) return "";
  try {
    const url = new URL(raw);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch {
    return "";
  }
}

export function formatShipmentDateRo(value) {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("ro-RO", {
    timeZone: "Europe/Bucharest",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(d);
}

export function buildShipmentPickupEmailContent({
  displayNo,
  awb = null,
  trackingUrl = null,
  etaLabel = null,
  slotLabel = null,
  courierName = null,
  shippedAt = null,
  orderLink = null,
  returnLink = null,
}) {
  const awbText = cleanEmailValue(awb);
  const courierText = cleanEmailValue(courierName);
  const tracking = safeEmailUrl(trackingUrl);
  const eta = cleanEmailValue(etaLabel);
  const slot = cleanEmailValue(slotLabel);
  const shippedText = formatShipmentDateRo(shippedAt);
  const etaText = [eta, slot ? `în intervalul ${slot}` : ""].filter(Boolean).join(" ");

  const subject = `Comanda ta a fost predată curierului - ${BRAND_NAME}`;

  const detailRows = [
    ["Număr comandă", displayNo],
    ["Curier", courierText],
    ["AWB", awbText],
    ["Data expedierii", shippedText],
    ["Livrare estimată", etaText],
  ].filter(([, v]) => cleanEmailValue(v));

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <h2 style="color:#111827;margin:0 0 8px;">Comanda ta este în drum spre tine 🚚</h2>
  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    Comanda ta pe <strong>${BRAND_NAME}</strong> a fost predată curierului.
  </p>

  <p style="color:#374151;margin:0 0 12px;line-height:1.5;">
    ${detailRows.map(([k, v]) => `<strong>${k}:</strong> ${escapeEmailHtml(v)}`).join("<br>\n    ")}
  </p>

  ${
    tracking
      ? `<p style="text-align:center;margin:18px 0;">
           <a href="${escapeEmailHtml(tracking)}" style="background:#4f46e5;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
             Urmărește coletul
           </a>
         </p>
         <p style="color:#6b7280;font-size:13px;margin:0 0 8px;text-align:center;">
           Sau accesează linkul: <a href="${escapeEmailHtml(tracking)}" style="color:#4f46e5;">${escapeEmailHtml(tracking)}</a>
         </p>`
      : ""
  }

  ${
    orderLink || returnLink
      ? `<p style="text-align:center;margin:18px 0 8px;">
           ${
             orderLink
               ? `<a href="${orderLink}" style="background:#6f4e43;color:#fff;padding:11px 18px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;margin:4px;">
                    Vezi comanda
                  </a>`
               : ""
           }
           ${
             returnLink
               ? `<a href="${returnLink}" style="background:#fff;color:#6f4e43;border:1px solid #6f4e43;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;margin:4px;">
                    Solicită / urmărește returul
                  </a>`
               : ""
           }
         </p>
         ${
           returnLink
             ? `<p style="color:#6b7280;font-size:12px;margin:0 0 8px;text-align:center;">
                  Returul poate fi solicitat după livrarea comenzii.
                </p>`
             : ""
         }
         ${
           orderLink
             ? `<p style="color:#6b7280;font-size:13px;margin:8px 0 0;text-align:center;word-break:break-all;">
                  Poți vedea detaliile comenzii aici: <a href="${orderLink}" style="color:#4b5563;">${orderLink}</a>
                </p>`
             : ""
         }`
      : ""
  }

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.
  </p>
</div>`.trim();

  const text = [
    `Comanda ta pe ${BRAND_NAME} a fost predată curierului.`,
    ...detailRows.map(([k, v]) => `${k}: ${v}`),
    tracking ? `Poți urmări coletul aici: ${tracking}` : "",
    orderLink ? `Vezi comanda: ${orderLink}` : "",
    returnLink ? `Solicită / urmărește returul (după livrare): ${returnLink}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return { subject, html, text };
}

export async function sendShipmentPickupEmail({
  to,
  orderId,
  awb,
  trackingUrl,
  etaLabel,
  slotLabel,
  courierName = null,
  shippedAt = null,
  userId = null,
}) {
  if (!to) return;
const order = await prisma.order.findUnique({
  where: { id: orderId },
  select: { id: true, orderNumber: true, userId: true, isGuestOrder: true, guestAccessExpiresAt: true },
});
const displayNo = order?.orderNumber || orderId;

  const baseUrl = APP_URL ? APP_URL.replace(/\/+$/, "") : null;
  const encodedOrderId = encodeURIComponent(orderId);
  const isGuestOrder = order?.isGuestOrder === true && !order?.userId;

  /*
   * Linkuri „Vezi comanda” + „Solicită / urmărește returul”:
   *  - cont: pagina normală a comenzii din cont (fără token);
   *  - guest: token stateless dedicat (guestOrderAccessToken) - nu atinge
   *    guestAccessTokenHash, deci linkurile din emailurile anterioare
   *    rămân valabile. Fără token (acces expirat) -> fără linkuri.
   * Eligibilitatea returului (DELIVERED etc.) rămâne verificată în backend.
   */
  let orderLink = null;
  let returnLink = null;

  if (baseUrl && order) {
    if (isGuestOrder) {
      const orderToken = createGuestOrderAccessToken({
        orderId: order.id,
        expiresAt: order.guestAccessExpiresAt,
      });

      if (orderToken) {
        const q = `?orderToken=${encodeURIComponent(orderToken)}`;
        orderLink = `${baseUrl}/comanda-guest/${encodedOrderId}${q}`;
        returnLink = `${baseUrl}/retur-guest/${encodedOrderId}${q}`;
      }
    } else {
      orderLink = `${baseUrl}/comanda/${encodedOrderId}`;
      returnLink = `${baseUrl}/comanda/${encodedOrderId}#retur`;
    }
  }

  const { subject, html, text } = buildShipmentPickupEmailContent({
    displayNo,
    awb,
    trackingUrl,
    etaLabel,
    slotLabel,
    courierName,
    shippedAt,
    orderLink,
    returnLink,
  });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "shipment_pickup",
    userId,
    orderId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   MESAJ NOU ÎN CONVERSAȚIE (USER <-> VENDOR) (sender: noreply@)

   Tranzacțional (nu marketing): fără unsubscribe/List-Unsubscribe.
   Preview-ul vine deja curățat din services/messageEmailNotifications.js
   (text simplu, scurtat, date de contact ascunse) și e oricum escapat aici.
   Linkul e absolut (APP_URL) și duce direct la conversație.
============================================================ */
export const MESSAGE_EMAIL_PUBLIC_BASE_URL = APP_URL || "https://www.artfest.ro";

export function buildNewMessageEmailContent({
  recipientRole,
  recipientFirstName = null,
  senderName = null,
  preview = null,
  link,
}) {
  const isVendorRecipient = recipientRole === "VENDOR";
  const firstName = cleanEmailValue(recipientFirstName);
  const sender = cleanEmailValue(senderName);
  const previewText = cleanEmailValue(preview);
  const url = safeEmailUrl(link);

  const subject = isVendorRecipient
    ? `Ai primit un mesaj nou pe ${BRAND_NAME}`
    : `Ai primit un răspuns nou pe ${BRAND_NAME}`;

  const greeting = firstName ? `Bună, ${firstName},` : "Bună,";

  const intro = isVendorRecipient
    ? sender
      ? `Ai primit un mesaj nou pe ${BRAND_NAME} de la ${sender}.`
      : `Ai primit un mesaj nou pe ${BRAND_NAME}.`
    : sender
      ? `${sender} ți-a trimis un mesaj pe ${BRAND_NAME}.`
      : `Ai primit un mesaj nou pe ${BRAND_NAME}.`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:22px;">
    <p style="color:#111827;margin:0 0 12px;line-height:1.5;">${escapeEmailHtml(greeting)}</p>
    <p style="color:#374151;margin:0 0 16px;line-height:1.5;">${escapeEmailHtml(intro)}</p>
    ${
      previewText
        ? `<div style="background:#f3f4f6;border-left:3px solid #6f4e43;border-radius:8px;padding:12px 14px;margin:0 0 18px;color:#374151;line-height:1.5;white-space:pre-line;word-break:break-word;">${escapeEmailHtml(previewText)}</div>`
        : ""
    }
    ${
      url
        ? `<p style="text-align:center;margin:18px 0 8px;">
             <a href="${escapeEmailHtml(url)}" style="background:#6f4e43;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
               Vezi conversația
             </a>
           </p>
           <p style="color:#6b7280;font-size:13px;margin:8px 0 0;text-align:center;word-break:break-all;">
             Sau accesează linkul: <a href="${escapeEmailHtml(url)}" style="color:#4b5563;">${escapeEmailHtml(url)}</a>
           </p>`
        : ""
    }
  </div>

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Pentru siguranța ta, răspunde doar din contul ${BRAND_NAME}. Nu primești alt email pentru mesajele următoare până nu deschizi conversația.<br>
    Acest email a fost generat automat de ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.
  </p>
</div>`.trim();

  const text = [
    greeting,
    intro,
    previewText,
    url ? `Vezi conversația: ${url}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  return { subject, html, text };
}

export async function sendNewMessageEmail({
  to,
  toName = null,
  userId = null,
  template,
  recipientRole,
  recipientFirstName = null,
  senderName = null,
  preview = null,
  link,
}) {
  if (!to || !template) return null;

  const { subject, html, text } = buildNewMessageEmailContent({
    recipientRole,
    recipientFirstName,
    senderName,
    preview,
    link,
  });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    toName,
    subject,
    template,
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   VENDOR DEACTIVATE CONFIRM (sender: admin@)
============================================================ */
export async function sendVendorDeactivateConfirmEmail({ to, link, userId = null }) {
  if (!to || !link) return;

  const { html, text, subject } = await withLogo(vendorDeactivateConfirmTemplate, { link });

  return sendMailLogged({
    senderKey: "admin",
    to,
    subject,
    template: "vendor_deactivate_confirm",
    userId,
    mailOptions: {
      ...senderEnvelope("admin"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   WAITLIST: Marketplace (sender: noreply) + List-Unsubscribe
============================================================ */
export async function sendMarketplaceWaitlistEmail({
  to,
  subject,
  html,
  preheader,
  senderKey = "noreply",
  userId = null,
}) {
  if (!to || !subject || !html) return;

  // folosim mecanismul existent de one-click unsubscribe
  // IMPORTANT: category distinct ca să nu se amestece cu marketing
  const unsubUrl = buildUnsubscribeLink({ email: to, category: "marketplace_waitlist" });
  const listUnsubHeaders = buildListUnsubscribeHeaders({ email: to, category: "marketplace_waitlist" });

  const finalHtml = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  ${
    preheader
      ? `<span style="display:none !important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;">${String(
          preheader
        )}</span>`
      : ""
  }

  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <div style="background:#ffffff;border-radius:12px;padding:18px 16px;border:1px solid #e5e7eb;">
    ${String(html)}
  </div>

  <p style="font-size:11px;color:#9ca3af;text-align:center;margin:16px 0 0;line-height:1.35;">
    Primești acest email pentru că te-ai înscris pe lista de așteptare Marketplace ${BRAND_NAME}.<br/>
    ${
      unsubUrl
        ? `Dacă nu mai vrei notificări, te poți <a href="${unsubUrl}" style="color:#6b7280;">dezabona aici</a>.`
        : ""
    }
  </p>
</div>`.trim();

  const text = [
    stripHtml(html),
    "",
    `Primești acest email pentru că te-ai înscris pe lista de așteptare Marketplace ${BRAND_NAME}.`,
    unsubUrl ? `Dezabonare: ${unsubUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey,
    to,
    subject,
    template: "marketplace_waitlist",
    userId,
    mailOptions: {
      ...senderEnvelope(senderKey),
      to,
      subject,
      html: finalHtml,
      text,
      headers: {
        ...AUTO_HEADERS,
        ...listUnsubHeaders,
      },
    },
  });
}
export async function sendUserSupportReplyEmail({
  to,
  name,
  subject,
  reply,
  ticketId,
}) {
  if (!to) return;

  const ticketLink =
    APP_URL && ticketId
      ? `${APP_URL.replace(/\/+$/, "")}/support/tickets/${encodeURIComponent(ticketId)}`
      : null;

  const { html, text, subject: emailSubject } = await withLogo(userSupportReplyTemplate, {
    name,
    subject,
    reply,
    link: ticketLink,
  });

  return sendMailLogged({
    senderKey: "support", // sau "noreply" dacă vrei, dar reply-to să fie support
    to,
    subject: emailSubject,
    template: "user_support_reply",
    ticketId,
    toName: name || null,
    mailOptions: {
      ...senderEnvelope("support"),
      to,
      subject: emailSubject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}
export async function sendVendorNewOrderEmail({
  to,
  vendorName,
  order,
  items,
  customerName,
  total,
  currency = "RON",
}) {
  if (!to || !order) return;

  const displayNo = order.orderNumber || order.id;
  const orderLink = APP_URL
    ? `${APP_URL}/vendor/orders?order=${encodeURIComponent(order.id)}`
    : null;

  const subject = `Ai primit o comandă nouă #${displayNo} - ${BRAND_NAME}`;

  const rows = (items || [])
    .map(
      (it) => `
<tr>
  <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;">${it.title}</td>
  <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;text-align:center;">x${it.qty}</td>
  <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;text-align:right;">
    ${formatMoney(Number(it.price || 0) * Number(it.qty || 0), currency)}
  </td>
</tr>`
    )
    .join("");

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;">
  </div>

  <h2>Ai primit o comandă nouă</h2>
  <p>Bună, <strong>${vendorName || "vendor"}</strong>,</p>
  <p>Ai primit comanda <strong>#${displayNo}</strong> de la <strong>${customerName || "Client"}</strong>.</p>

  <p><strong>Total vendor:</strong> ${formatMoney(total || 0, currency)}</p>

  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#fff;border-radius:8px;overflow:hidden;">
    <thead>
      <tr style="background:#f3f4f6;">
        <th align="left" style="padding:8px;">Produs</th>
        <th align="center" style="padding:8px;">Cantitate</th>
        <th align="right" style="padding:8px;">Total</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>

  ${
    orderLink
      ? `<p style="text-align:center;margin:24px 0;">
          <a href="${orderLink}" style="background:#111827;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;">
            Vezi comanda
          </a>
        </p>`
      : ""
  }

  <p style="font-size:12px;color:#9ca3af;text-align:center;margin-top:28px;">
    Email generat automat de ${BRAND_NAME}.
  </p>
</div>`.trim();

  const text = [
    `Ai primit o comandă nouă #${displayNo}`,
    `Client: ${customerName || "Client"}`,
    `Total vendor: ${formatMoney(total || 0, currency)}`,
    "",
    "Produse:",
    ...(items || []).map(
      (it) => `- ${it.title} x${it.qty} = ${formatMoney(Number(it.price || 0) * Number(it.qty || 0), currency)}`
    ),
    "",
    orderLink ? `Vezi comanda: ${orderLink}` : "",
  ].filter(Boolean).join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "vendor_new_order",
    orderId: order.id,
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   QUOTE REQUESTS - CERERE NOUĂ DE OFERTĂ (VENDOR)
============================================================ */

export async function sendVendorNewQuoteRequestEmail({
  to,
  vendorName,
  customerName,
  quoteId,
  source,
  targetTitle,
  quantity,
  message = null,
}) {
  if (!to || !quoteId) {
    return;
  }

  const safeVendorName =
    escapeEmailHtml(
      vendorName ||
      "Vânzător"
    );

  const safeCustomerName =
    escapeEmailHtml(
      customerName ||
      "Un client"
    );

  const safeTargetTitle =
    escapeEmailHtml(
      targetTitle ||
      (
        source === "PRODUCT"
          ? "produs"
          : "magazin"
      )
    );

  const safeMessage =
    message
      ? escapeEmailHtml(
          String(message)
        )
      : null;

  const normalizedQuantity =
    Number.isFinite(
      Number(quantity)
    )
      ? Math.max(
          1,
          Math.round(
            Number(quantity)
          )
        )
      : 1;

  const quoteLink =
    APP_URL
      ? `${APP_URL}/?assistant=vendor-quote&quoteId=${encodeURIComponent(
          quoteId
        )}`
      : null;

  const isProduct =
    source === "PRODUCT";

  const subject =
    isProduct
      ? `Ai primit o cerere de ofertă pentru ${targetTitle || "un produs"} - ${BRAND_NAME}`
      : `Ai primit o cerere nouă de ofertă - ${BRAND_NAME}`;

  const html = `
<div
  style="
    font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;
    max-width:640px;
    margin:auto;
    padding:20px;
    background:#f9fafb;
    border-radius:12px;
  "
>
  <div
    style="
      text-align:center;
      margin-bottom:20px;
    "
  >
    <img
      src="${EMAIL_LOGO_URL}"
      alt="${BRAND_NAME} logo"
      width="120"
      style="
        display:block;
        margin:0 auto;
        border:0;
        outline:none;
        text-decoration:none;
        max-width:120px;
        height:auto;
      "
    >
  </div>

  <div
    style="
      background:#ffffff;
      border:1px solid #e5e7eb;
      border-radius:14px;
      padding:22px;
    "
  >
    <h2
      style="
        color:#111827;
        margin:0 0 12px;
        font-size:22px;
      "
    >
      Ai primit o cerere nouă de ofertă
    </h2>

    <p
      style="
        color:#374151;
        margin:0 0 12px;
        line-height:1.6;
      "
    >
      Bună, <strong>${safeVendorName}</strong>!
    </p>

    <p
      style="
        color:#374151;
        margin:0 0 18px;
        line-height:1.6;
      "
    >
      <strong>${safeCustomerName}</strong>
      ${
        isProduct
          ? `este interesat de produsul <strong>„${safeTargetTitle}”</strong> și îți solicită o ofertă.`
          : `ți-a trimis o cerere de ofertă pentru magazinul tău.`
      }
    </p>

    <div
      style="
        background:#f8f6f4;
        border-radius:12px;
        padding:16px;
        margin:0 0 18px;
      "
    >
      ${
        isProduct
          ? `
            <p
              style="
                margin:0 0 8px;
                color:#374151;
                line-height:1.5;
              "
            >
              <strong>Produs:</strong>
              ${safeTargetTitle}
            </p>
          `
          : ""
      }

      <p
        style="
          margin:0${
            safeMessage
              ? " 0 8px"
              : ""
          };
          color:#374151;
          line-height:1.5;
        "
      >
        <strong>Cantitate:</strong>
        ${normalizedQuantity}
      </p>

      ${
        safeMessage
          ? `
            <div
              style="
                margin-top:14px;
                padding-top:14px;
                border-top:1px solid #e5e7eb;
              "
            >
              <p
                style="
                  margin:0 0 6px;
                  color:#374151;
                  font-weight:600;
                "
              >
                Mesajul clientului:
              </p>

              <p
                style="
                  margin:0;
                  color:#4b5563;
                  line-height:1.6;
                  white-space:pre-wrap;
                "
              >${safeMessage}</p>
            </div>
          `
          : ""
      }
    </div>

    <p
      style="
        color:#374151;
        margin:0 0 18px;
        line-height:1.6;
      "
    >
      Intră în Artfest pentru a vedea toate detaliile cererii,
      a discuta cu clientul și a trimite oferta.
    </p>

    ${
      quoteLink
        ? `
          <p
            style="
              text-align:center;
              margin:24px 0 8px;
            "
          >
            <a
              href="${quoteLink}"
              style="
                display:inline-block;
                background:#111827;
                color:#ffffff;
                padding:12px 20px;
                border-radius:8px;
                text-decoration:none;
                font-weight:600;
              "
            >
              Vezi cererea de ofertă
            </a>
          </p>
        `
        : ""
    }
  </div>

  <p
    style="
      font-size:12px;
      color:#9ca3af;
      text-align:center;
      margin:20px 0 0;
    "
  >
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>
`.trim();

  const text = [
    "Ai primit o cerere nouă de ofertă",
    "",
    `Bună, ${vendorName || "Vânzător"}!`,
    "",
    isProduct
      ? `${customerName || "Un client"} este interesat de produsul „${targetTitle || "Produs"}” și îți solicită o ofertă.`
      : `${customerName || "Un client"} ți-a trimis o cerere de ofertă pentru magazinul tău.`,
    "",
    isProduct
      ? `Produs: ${targetTitle || "Produs"}`
      : "",
    `Cantitate: ${normalizedQuantity}`,
    message
      ? `Mesajul clientului: ${String(message)}`
      : "",
    "",
    "Intră în Artfest pentru a vedea toate detaliile cererii, a discuta cu clientul și a trimite oferta.",
    quoteLink
      ? `Vezi cererea de ofertă: ${quoteLink}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey:
      "noreply",

    to,

    subject,

    template:
      "vendor_new_quote_request",

    toName:
      vendorName ||
      null,

    mailOptions: {
      ...senderEnvelope(
        "noreply"
      ),

      to,

      subject,

      html,

      text,

      headers:
        AUTO_HEADERS,
    },
  });
}

/*
 * Cerere publică nouă de client, potrivită cu categoriile magazinului
 * (services/customerRequestVendorNotifications.js). Conține DOAR date
 * deja publice pe pagina cererii (titlu, categorie, buget, termen) -
 * nimic despre client (nume, email, telefon, adresă).
 */
export async function sendVendorCustomerRequestMatchEmail({
  to,
  vendorName,
  requestId,
  requestTitle,
  categoryLabel,
  budgetText = "",
  deadlineText = "",
}) {
  if (!to || !requestId) {
    return;
  }

  const requestLink = APP_URL
    ? `${APP_URL}/cereri/${encodeURIComponent(requestId)}`
    : null;

  const subject = `O cerere nouă pe ${BRAND_NAME} ți s-ar putea potrivi`;

  const rows = [
    ["Cerere", requestTitle],
    ["Categorie", categoryLabel],
    ["Buget", budgetText],
    ["Termen", deadlineText],
  ].filter(([, value]) => String(value || "").trim());

  const rowsHtml = rows
    .map(
      ([label, value]) => `
        <tr>
          <td style="padding:6px 12px 6px 0;color:#6b7280;white-space:nowrap;vertical-align:top;">${escapeEmailHtml(label)}</td>
          <td style="padding:6px 0;color:#111827;font-weight:600;">${escapeEmailHtml(value)}</td>
        </tr>`
    )
    .join("");

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px;">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:22px;">
    <h2 style="color:#111827;margin:0 0 12px;font-size:22px;">O cerere nouă ți s-ar putea potrivi</h2>

    <p style="color:#374151;margin:0 0 16px;line-height:1.6;">
      Bună, ${escapeEmailHtml(vendorName || "Vânzător")}! A fost publicată o cerere
      într-o categorie în care ai produse pe ${BRAND_NAME}.
    </p>

    <table role="presentation" style="border-collapse:collapse;margin:0 0 16px;font-size:14px;">${rowsHtml}</table>

    <p style="color:#374151;margin:0 0 18px;line-height:1.6;">
      Vezi detaliile și trimite o ofertă dacă te interesează.
    </p>

    ${
      requestLink
        ? `
    <p style="text-align:center;margin:24px 0 8px;">
      <a href="${requestLink}" style="display:inline-block;background:#111827;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;">
        Vezi cererea și trimite ofertă
      </a>
    </p>`
        : ""
    }
  </div>

  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:20px 0 0;">
    Primești acest email pentru că magazinul tău are produse în categoria cererii.
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>
`.trim();

  const text = [
    "O cerere nouă ți s-ar putea potrivi",
    "",
    `Bună, ${vendorName || "Vânzător"}!`,
    `A fost publicată o cerere într-o categorie în care ai produse pe ${BRAND_NAME}.`,
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    "Vezi detaliile și trimite o ofertă dacă te interesează.",
    requestLink ? `Vezi cererea și trimite ofertă: ${requestLink}` : "",
  ]
    .filter((line, index, all) => line || all[index - 1])
    .join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "vendor_customer_request_match",
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/*
 * „Modificări solicitate” la un produs - UN email per solicitare (trimis
 * doar din adminRequestProductChanges). Fără ton alarmant: produsul,
 * motivele, observația Artfest și linkul spre pagina dedicată.
 */
export async function sendVendorProductChangesRequestedEmail({
  to,
  vendorName,
  productId,
  productTitle,
  reasons = [],
  note = "",
}) {
  if (!to || !productId) {
    return;
  }

  const link = APP_URL
    ? `${APP_URL}/vendor/products/${encodeURIComponent(productId)}/modificari`
    : null;

  const subject = "Produsul tău necesită câteva modificări";
  const title = productTitle || "Produsul tău";
  const cleanNote = String(note || "").trim();

  const reasonsHtml = reasons.length
    ? `<ul style="margin:0 0 16px;padding-left:20px;color:#111827;line-height:1.7;">${reasons
        .map((label) => `<li>${escapeEmailHtml(label)}</li>`)
        .join("")}</ul>`
    : "";

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px;">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:22px;">
    <h2 style="color:#111827;margin:0 0 12px;font-size:22px;">Câteva modificări pentru produsul tău</h2>

    <p style="color:#374151;margin:0 0 16px;line-height:1.6;">
      Bună, ${escapeEmailHtml(vendorName || "Vânzător")}! Am verificat produsul
      <strong>„${escapeEmailHtml(title)}”</strong> și îți propunem câteva completări.
    </p>

    ${reasons.length ? `<p style="color:#374151;margin:0 0 6px;font-weight:600;">Ce trebuie să modifici</p>${reasonsHtml}` : ""}

    ${
      cleanNote
        ? `
    <div style="background:#f8f6f4;border-radius:12px;padding:14px 16px;margin:0 0 18px;">
      <p style="margin:0 0 6px;color:#374151;font-weight:600;">Observația ${BRAND_NAME}</p>
      <p style="margin:0;color:#4b5563;line-height:1.6;white-space:pre-wrap;">${escapeEmailHtml(cleanNote)}</p>
    </div>`
        : ""
    }

    <p style="color:#374151;margin:0 0 18px;line-height:1.6;">
      După ce faci modificările, apasă „Am făcut modificările”, iar noi verificăm din nou produsul.
    </p>

    ${
      link
        ? `
    <p style="text-align:center;margin:24px 0 8px;">
      <a href="${link}" style="display:inline-block;background:#111827;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;">
        Vezi modificările
      </a>
    </p>`
        : ""
    }
  </div>

  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:20px 0 0;">
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>
`.trim();

  const text = [
    "Câteva modificări pentru produsul tău",
    "",
    `Bună, ${vendorName || "Vânzător"}! Am verificat produsul „${title}” și îți propunem câteva completări.`,
    "",
    ...(reasons.length ? ["Ce trebuie să modifici:", ...reasons.map((label) => `- ${label}`), ""] : []),
    ...(cleanNote ? [`Observația ${BRAND_NAME}:`, cleanNote, ""] : []),
    "După ce faci modificările, apasă „Am făcut modificările”, iar noi verificăm din nou produsul.",
    link ? `Vezi modificările: ${link}` : "",
  ]
    .filter((line, index, all) => line || all[index - 1])
    .join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "vendor_product_changes_requested",
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

export async function sendVendorCommissionInvoiceEmail({
  to,
  vendorName,
  invoiceNumber,
  totalGross,
  currency = "RON",
  attachments = [],
}) {
  if (!to) return;

  const totalLabel = formatMoney(totalGross || 0, currency);
  const subject = `Factura comision Artfest ${invoiceNumber}`;

 const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <h2 style="color:#111827;margin:0 0 8px;">A fost emisă factura de comision</h2>

  <p style="color:#374151;margin:0 0 12px;">
    Bună${vendorName ? `, ${vendorName}` : ""},
  </p>

  <p style="color:#374151;margin:0 0 12px;">
    Atașat găsești factura pentru comisionul Artfest aferent perioadei de facturare.
  </p>

  <p style="color:#374151;margin:0 0 12px;">
    Pentru achitare, intră în dashboard-ul tău de vendor, în pagina
    <strong>Facturare și comisioane</strong>, apoi deschide tabul
    <strong>Facturi emise de platformă</strong>.
  </p>

  ${
    APP_URL
      ? `<p style="text-align:center;margin:22px 0;">
           <a href="${APP_URL}/vendor/invoices"
              style="background:#111827;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
             Vezi facturile în dashboard
           </a>
         </p>`
      : ""
  }

  <p style="color:#374151;margin:0 0 16px;">
    <strong>Număr factură:</strong> ${invoiceNumber}<br>
    <strong>Total factură:</strong> ${totalLabel}
  </p>

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>`.trim();

  const text = [
  `Bună${vendorName ? `, ${vendorName}` : ""},`,
  "",
  "Atașat găsești factura pentru comisionul Artfest aferent perioadei de facturare.",
  "",
  "Pentru achitare, intră în dashboard-ul tău de vendor > Facturare și comisioane > Facturi emise de platformă.",
  APP_URL ? `Link: ${APP_URL}/vendor/invoices` : "",
  "",
  `Număr factură: ${invoiceNumber}`,
  `Total factură: ${totalLabel}`,
].join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "vendor_commission_invoice",
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
      attachments,
    },
  });
}

/* ============================================================
   ARTFEST DATOREAZĂ VENDORULUI (audit 2026-09-16) - solicitare
   document (factură SAU documente fiscale, în funcție de
   VendorBilling.sellerType - vezi adminInvoicesRoutes.js pentru
   decizia server-side, NU se decide aici). Mirror STRUCTURAL de
   sendVendorCommissionInvoiceEmail (același transport, șablon,
   senderKey) - doar conținut diferit, per cerința explicită de a NU
   presupune că persoana fizică fără formă juridică poate emite
   factură.
============================================================ */

const WHATSAPP_PAYOUT_NUMBER_DISPLAY = "0760 565 147";
const WHATSAPP_PAYOUT_LINK = "https://wa.me/40760565147";

/**
 * CORECTAT (audit facturare, 2026-09-23): NU este o sumă datorată de
 * Artfest - în modelul actual, Artfest nu mai are de plătit vendorului
 * pe această cale (CARD: transfer Stripe direct la plată; COD: Artfest
 * nu încasează niciodată suma produselor). E STRICT o cerere de factură
 * pentru reconcilierea comisionului lunar (vendorul datorează comision
 * Artfest, nu invers) - vendor CU formă juridică (verified_business:
 * SRL/PFA/II/IF).
 */
export async function sendVendorPayoutInvoiceRequestEmail({
  to,
  vendorName,
  periodLabel,
}) {
  if (!to) return;

  const subject = `Solicitare factură - reconciliere comision ${BRAND_NAME}`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <h2 style="color:#111827;margin:0 0 8px;">Solicitare factură</h2>

  <p style="color:#374151;margin:0 0 12px;">
    Bună${vendorName ? `, ${vendorName}` : ""},
  </p>

  <p style="color:#374151;margin:0 0 12px;">
    Pentru reconcilierea internă a comisionului ${BRAND_NAME} aferent perioadei
    <strong>${periodLabel}</strong>, te rugăm să ne transmiți factura ta.
  </p>

  <p style="color:#374151;margin:0 0 12px;">
    Poți trimite factura:
  </p>
  <ul style="color:#374151;margin:0 0 16px;padding-left:20px;">
    <li>WhatsApp: <strong>${WHATSAPP_PAYOUT_NUMBER_DISPLAY}</strong></li>
    <li>prin Suport ${BRAND_NAME}, deschizând un tichet și atașând documentul${APP_URL ? ` (<a href="${APP_URL}/vendor/support">${APP_URL}/vendor/support</a>)` : ""}</li>
  </ul>

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>`.trim();

  const text = [
    `Bună${vendorName ? `, ${vendorName}` : ""},`,
    "",
    `Pentru reconcilierea internă a comisionului ${BRAND_NAME} aferent perioadei ${periodLabel}, te rugăm să ne transmiți factura ta.`,
    "",
    "Poți trimite factura:",
    `- WhatsApp: ${WHATSAPP_PAYOUT_NUMBER_DISPLAY}`,
    `- prin Suport ${BRAND_NAME}, deschizând un tichet și atașând documentul${APP_URL ? ` (${APP_URL}/vendor/support)` : ""}`,
  ].join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "vendor_payout_invoice_request",
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/**
 * CORECTAT (audit facturare, 2026-09-23): NU este o sumă datorată de
 * Artfest (vezi nota de la sendVendorPayoutInvoiceRequestEmail) - vendor
 * PERSOANĂ FIZICĂ, FĂRĂ formă juridică (independent_creator). NU i se
 * cere factură (nu presupunem că poate emite una) - i se cer STRICT
 * documentele fiscale necesare pentru reconcilierea comisionului lunar,
 * fără nicio promisiune de plată (cerință explicită, audit 2026-09-16,
 * reconfirmată 2026-09-23).
 */
export async function sendVendorPayoutFiscalDocsRequestEmail({
  to,
  vendorName,
  periodLabel,
}) {
  if (!to) return;

  const subject = `Documente fiscale necesare - reconciliere comision ${BRAND_NAME}`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>

  <h2 style="color:#111827;margin:0 0 8px;">Documente fiscale necesare</h2>

  <p style="color:#374151;margin:0 0 12px;">
    Bună${vendorName ? `, ${vendorName}` : ""},
  </p>

  <p style="color:#374151;margin:0 0 12px;">
    Pentru reconcilierea internă a comisionului ${BRAND_NAME} aferent perioadei
    <strong>${periodLabel}</strong>, avem nevoie de verificarea documentelor fiscale
    necesare pentru situația ta.
  </p>

  <p style="color:#374151;margin:0 0 12px;">
    Te rugăm să ne contactezi prin:
  </p>
  <ul style="color:#374151;margin:0 0 12px;padding-left:20px;">
    <li>WhatsApp: <strong>${WHATSAPP_PAYOUT_NUMBER_DISPLAY}</strong></li>
    <li>Suport ${BRAND_NAME}${APP_URL ? ` (<a href="${APP_URL}/vendor/support">${APP_URL}/vendor/support</a>)` : ""}</li>
  </ul>

  <p style="color:#374151;margin:0 0 16px;">
    Nu este necesar să emiți o factură dacă nu ai o formă juridică autorizată.
  </p>

  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>`.trim();

  const text = [
    `Bună${vendorName ? `, ${vendorName}` : ""},`,
    "",
    `Pentru reconcilierea internă a comisionului ${BRAND_NAME} aferent perioadei ${periodLabel}, avem nevoie de verificarea documentelor fiscale necesare pentru situația ta.`,
    "",
    "Te rugăm să ne contactezi prin:",
    `- WhatsApp: ${WHATSAPP_PAYOUT_NUMBER_DISPLAY}`,
    `- Suport ${BRAND_NAME}${APP_URL ? ` (${APP_URL}/vendor/support)` : ""}`,
    "",
    "Nu este necesar să emiți o factură dacă nu ai o formă juridică autorizată.",
  ].join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "vendor_payout_fiscal_docs_request",
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   HOMEPAGE FEATURE – VENDOR SELECTAT
============================================================ */

function escapeEmailHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatHomepageFeatureDate(value) {
  if (!value) {
    return "";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  // ora României explicit - serverul (Render) rulează în UTC
  return date.toLocaleDateString(
    "ro-RO",
    {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "Europe/Bucharest",
    }
  );
}

/**
 * Conținutul emailului „Produsul zilei” / „Artizanul săptămânii”
 * (fără trimitere) - folosit și pentru preview în teste / admin.
 * Datele se afișează în ora României; endsAt e exclusiv (miezul nopții
 * după ultima zi), deci ultima zi afișată = endsAt - 1 ms.
 */
export function buildHomepageFeatureEmail({
  vendorName = "",
  firstName = null,
  featureId,
  featureType,
  productId = null,
  productTitle = null,
  storeName = null,
  storeSlug = null,
  startsAt,
  endsAt,
}) {
  const isProductOfDay = featureType === "PRODUCT_OF_DAY";
  const greetingName = String(firstName || vendorName || "").trim();
  const greeting = greetingName ? `Bună, ${greetingName},` : "Bună,";

  const startLabel = formatHomepageFeatureDate(startsAt);
  const endDate = endsAt ? new Date(new Date(endsAt).getTime() - 1) : null;
  const endLabel = endDate ? formatHomepageFeatureDate(endDate) : "";

  const ctaUrl = isProductOfDay
    ? productId && APP_URL
      ? `${APP_URL}/produs/${encodeURIComponent(productId)}`
      : null
    : storeSlug && APP_URL
      ? `${APP_URL}/magazin/${encodeURIComponent(storeSlug)}`
      : null;
  const ctaLabel = isProductOfDay ? "Vezi produsul" : "Vezi magazinul meu";

  // reducerea rămâne opțională și suportată integral de vendor (flux existent)
  const promotionLink =
    APP_URL && featureId ? `${APP_URL}/vendor/promovari?featureId=${encodeURIComponent(featureId)}` : null;

  const subject = isProductOfDay
    ? `Produsul tău va fi Produsul zilei pe ${BRAND_NAME} ✨`
    : `Săptămâna viitoare ești Artizanul săptămânii pe ${BRAND_NAME} ✨`;

  const paragraphs = isProductOfDay
    ? [
        "Avem o veste frumoasă: produsul tău",
        { strong: `„${productTitle || "produsul tău"}”` },
        `a fost selectat pentru a fi Produsul zilei pe ${BRAND_NAME}.`,
        { line: `📅 Data promovării: ${startLabel}` },
        "În acea zi, produsul va beneficia de vizibilitate suplimentară în platformă.",
        {
          list: "Până atunci, îți recomandăm să verifici:",
          items: [
            "stocul / disponibilitatea;",
            "fotografiile;",
            "descrierea;",
            "prețul și opțiunile produsului.",
          ],
        },
        `Poți folosi această selecție și în propriile postări pentru a le spune clienților că produsul tău este promovat pe ${BRAND_NAME}.`,
      ]
    : [
        "Avem o veste frumoasă pentru tine: magazinul tău",
        ...(storeName ? [{ strong: `„${storeName}”` }] : []),
        `a fost selectat ca „Artizanul săptămânii” pe ${BRAND_NAME}.`,
        { line: `📅 Perioada promovării: ${startLabel}${endLabel ? ` – ${endLabel}` : ""}` },
        `Pe parcursul săptămânii, magazinul și creațiile tale vor beneficia de vizibilitate suplimentară în ${BRAND_NAME}.`,
        "Ai o săptămână la dispoziție pentru a pregăti magazinul.",
        {
          list: "Îți recomandăm să verifici:",
          items: [
            "produsele active;",
            "stocurile;",
            "fotografiile;",
            "descrierile;",
            "bannerul și informațiile magazinului;",
            "produsele pe care vrei să le scoți în evidență.",
          ],
        },
        `Poți anunța și comunitatea ta că urmează să fii Artizanul săptămânii pe ${BRAND_NAME}.`,
      ];

  const closing = isProductOfDay
    ? `Mulțumim că faci parte din comunitatea ${BRAND_NAME} 🤍`
    : `Ne bucurăm să te avem în comunitatea ${BRAND_NAME} 🤍`;

  const discountLine =
    "Opțional, poți alege din contul tău o reducere proprie pentru perioada promovării (suportată integral de tine); fără reducere, promovarea rămâne activă la prețul normal.";

  const P = (inner) => `<p style="color:#374151;margin:0 0 12px;line-height:1.6;">${inner}</p>`;

  const htmlBody = paragraphs
    .map((part) => {
      if (typeof part === "string") return P(escapeEmailHtml(part));
      if (part.strong) return P(`<strong>${escapeEmailHtml(part.strong)}</strong>`);
      if (part.line) return P(`<strong>${escapeEmailHtml(part.line)}</strong>`);
      return `${P(escapeEmailHtml(part.list))}
    <ul style="color:#374151;margin:0 0 14px;padding-left:20px;line-height:1.6;">
      ${part.items.map((item) => `<li>${escapeEmailHtml(item)}</li>`).join("\n      ")}
    </ul>`;
    })
    .join("\n    ");

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME}" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:22px;">
    ${P(escapeEmailHtml(greeting))}
    ${htmlBody}
    ${
      ctaUrl
        ? `<p style="text-align:center;margin:20px 0;">
      <a href="${escapeEmailHtml(ctaUrl)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:600;">${ctaLabel}</a>
    </p>`
        : ""
    }
    ${
      promotionLink
        ? `<p style="color:#6b7280;margin:0 0 14px;font-size:13px;line-height:1.5;">${escapeEmailHtml(
            discountLine
          )} <a href="${escapeEmailHtml(promotionLink)}" style="color:#4b5563;">Setează reducerea</a></p>`
        : ""
    }
    ${P(escapeEmailHtml(closing))}
    <p style="color:#374151;margin:0;line-height:1.6;">Echipa ${BRAND_NAME}</p>
  </div>
</div>`.trim();

  const text = [
    greeting,
    "",
    ...paragraphs.flatMap((part) => {
      if (typeof part === "string") return [part, ""];
      if (part.strong) return [part.strong, ""];
      if (part.line) return [part.line, ""];
      return [part.list, ...part.items.map((item) => `- ${item}`), ""];
    }),
    ...(ctaUrl ? [`${ctaLabel}: ${ctaUrl}`, ""] : []),
    ...(promotionLink ? [`${discountLine} ${promotionLink}`, ""] : []),
    closing,
    "",
    `Echipa ${BRAND_NAME}`,
  ].join("\n");

  return { subject, html, text };
}

export function homepageFeatureEmailTemplate(featureId) {
  return `homepage_feature:${featureId}`;
}

export async function sendHomepageFeatureSelectedEmail({
  to,
  userId = null,
  vendorName,
  firstName = null,
  featureId,
  featureType,
  productId = null,
  productTitle = null,
  storeName = null,
  storeSlug = null,
  startsAt,
  endsAt,
}) {
  if (!to || !featureId) {
    return null;
  }

  const { subject, html, text } = buildHomepageFeatureEmail({
    vendorName,
    firstName,
    featureId,
    featureType,
    productId,
    productTitle,
    storeName,
    storeSlug,
    startsAt,
    endsAt,
  });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    // per promovare -> EmailLog permite verificarea anti-duplicate
    template: homepageFeatureEmailTemplate(featureId),
    userId,
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   TÂRGUL DE CRĂCIUN ARTFEST – INVITAȚIE VENDORI
   Comunicare operațională / de parteneriat (nu marketing): pornită
   manual din Admin, deduplicată per vendor în ArtfestBroadcastDelivery.
============================================================ */

export function artfestFairInviteTemplate(campaignKey) {
  return `artfest_fair_invite:${campaignKey}`;
}

export function buildArtfestFairInviteEmail({ vendorName = "", firstName = null } = {}) {
  const greetingName = String(firstName || vendorName || "").trim();
  const greeting = greetingName ? `Bună, ${greetingName},` : "Bună,";

  const subject = "Te invităm la Târgul de Crăciun Artfest 🎄";
  const preheader = "Participă fizic sau trimite-ne produsele tale.";
  const ctaLabel = "Înscrie-te la târg";
  const ctaUrl = `${APP_URL || "https://www.artfest.ro"}/vendor/targ-artfest`;

  const intro = [
    "Artfest iese din online.",
    "Anul acesta vrem să aducem creațiile comunității Artfest în fața publicului, la Târgul de Crăciun din Buzău.",
    "Dacă ești creator Artfest, poți participa în două moduri:",
  ];
  const options = [
    "fizic – alături de noi la târg;",
    "de la distanță – ne trimiți produsele tale, iar noi le prezentăm în cadrul standului Artfest.",
  ];
  const outro = "Dacă vrei să faci parte din această etapă, înscrie-te și spune-ne cum ai vrea să participi.";

  const P = (inner) => `<p style="color:#374151;margin:0 0 12px;line-height:1.6;">${inner}</p>`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <span style="display:none !important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;">${escapeEmailHtml(preheader)}</span>
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME}" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:22px;">
    ${P(escapeEmailHtml(greeting))}
    ${P(`<strong>${escapeEmailHtml(intro[0])}</strong>`)}
    ${P(escapeEmailHtml(intro[1]))}
    ${P(escapeEmailHtml(intro[2]))}
    <ul style="color:#374151;margin:0 0 14px;padding-left:20px;line-height:1.6;">
      ${options.map((item) => `<li>${escapeEmailHtml(item)}</li>`).join("\n      ")}
    </ul>
    ${P(escapeEmailHtml(outro))}
    <p style="text-align:center;margin:20px 0;">
      <a href="${escapeEmailHtml(ctaUrl)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:600;">${escapeEmailHtml(ctaLabel)}</a>
    </p>
    <p style="color:#374151;margin:0;line-height:1.6;">Echipa ${BRAND_NAME}</p>
  </div>
</div>`.trim();

  const text = [
    greeting,
    "",
    intro[0],
    "",
    intro[1],
    "",
    intro[2],
    "",
    ...options.map((item) => `• ${item}`),
    "",
    outro,
    "",
    `${ctaLabel}: ${ctaUrl}`,
    "",
    `Echipa ${BRAND_NAME}`,
  ].join("\n");

  return { subject, preheader, html, text, ctaUrl };
}

export async function sendArtfestFairInviteEmail({ to, userId = null, vendorName = "", firstName = null, campaignKey }) {
  if (!to || !campaignKey) throw new Error("artfest_fair_invite_missing_params");

  const { subject, html, text } = buildArtfestFairInviteEmail({ vendorName, firstName });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: artfestFairInviteTemplate(campaignKey),
    userId,
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   TÂRGUL ARTFEST – INVITAȚIE PENTRU MAGAZINELE NEACTIVATE
   Vânzători cu cont, dar fără magazin activat. Pornită manual din Admin,
   deduplicată per vendor în ArtfestBroadcastDelivery (cheie de campanie
   separată). E comunicare comercială => se trimite DOAR celor cu acord
   pentru noutăți/oferte (User.marketingOptIn), are link de dezabonare
   + List-Unsubscribe (către /api/unsubscribe), iar fără link valid nu pleacă.
============================================================ */

export function artfestFairActivationInviteTemplate(campaignKey) {
  return `artfest_fair_activation_invite:${campaignKey}`;
}

// Regula internă Artfest pentru Creatorii Independenți - text pregătit, NEaprobat încă.
// Rămâne dezactivat până la aprobarea explicită a textului (nu e prag legal).
export const ACTIVATION_INVITE_INDEPENDENT_CREATOR_NOTE =
  "Poți activa magazinul și fără firmă, ca „Creator Independent”. Potrivit unei reguli interne Artfest " +
  "(nu este un prag fiscal sau juridic stabilit de lege), dacă vânzările tale pe Artfest depășesc 10.000 lei " +
  "într-un an, pentru a continua să vinzi pe platformă îți vom cere să treci la un cont „Business Verificat” " +
  "(PFA, II, IF sau SRL). Obligațiile tale fiscale și legale le stabilești tu, în funcție de activitatea ta.";
export const ACTIVATION_INVITE_SHOW_INDEPENDENT_CREATOR_NOTE = false;

// opțiunea existentă în Artfest (sellerType independent_creator), fără nicio limită / scutire
export const ACTIVATION_INVITE_INDEPENDENT_CREATOR_OPTION =
  "Dacă nu ai firmă, poți activa magazinul și ca „Creator Independent”, opțiune disponibilă în Artfest. " +
  "Obligațiile tale fiscale și legale le stabilești tu, în funcție de activitatea ta.";

export function buildArtfestFairActivationInviteEmail({
  vendorName = "",
  firstName = null,
  ctaPath = "/onboarding",
  helpPhoneDisplay = "",
  helpPhoneTel = "",
  unsubscribeUrl = null,
  showIndependentCreatorNote = ACTIVATION_INVITE_SHOW_INDEPENDENT_CREATOR_NOTE,
} = {}) {
  const greetingName = String(firstName || vendorName || "").trim();
  const greeting = greetingName ? `Bună, ${greetingName},` : "Bună,";
  const base = APP_URL || "https://www.artfest.ro";
  const safePath = String(ctaPath || "/onboarding").startsWith("/") ? ctaPath : "/onboarding";

  const subject = "Activează-ți magazinul Artfest și înscrie-te la Târgul de Crăciun 🎄";
  const preheader = "Magazinul tău nu este încă activat. Finalizează activarea ca să te poți înscrie la târg.";
  const ctaLabel = "Activează-ți magazinul";
  const ctaUrl = `${base}${safePath}`;

  const paragraphs = [
    "Ai deja un cont de vânzător pe Artfest, dar <strong>magazinul tău nu este încă activat</strong>.",
    "Artfest iese din online: organizăm Târgul de Crăciun Artfest din Buzău, unde aducem creațiile comunității în fața publicului. Poți participa fizic, alături de noi, sau de la distanță, trimițându-ne produsele.",
    "Înscrierea la târg este disponibilă doar pentru magazinele active. Te invităm să finalizezi activarea magazinului, iar apoi poți solicita înscrierea la Târgul Artfest din contul tău.",
    ACTIVATION_INVITE_INDEPENDENT_CREATOR_OPTION,
  ];
  const note = showIndependentCreatorNote ? ACTIVATION_INVITE_INDEPENDENT_CREATOR_NOTE : null;
  const helpHtml = helpPhoneDisplay
    ? `Ai nevoie de ajutor cu activarea? Ne poți scrie sau suna la <a href="tel:${escapeEmailHtml(helpPhoneTel || helpPhoneDisplay)}" style="color:#111827;font-weight:600;">${escapeEmailHtml(helpPhoneDisplay)}</a>.`
    : "";
  const helpText = helpPhoneDisplay ? `Ai nevoie de ajutor cu activarea? Ne poți scrie sau suna la ${helpPhoneDisplay}.` : "";

  const P = (inner) => `<p style="color:#374151;margin:0 0 12px;line-height:1.6;">${inner}</p>`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <span style="display:none !important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;">${escapeEmailHtml(preheader)}</span>
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME}" width="120" height="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:22px;">
    ${P(escapeEmailHtml(greeting))}
    ${paragraphs.map((p, i) => P(i === 0 ? p : escapeEmailHtml(p))).join("\n    ")}
    ${note ? `<p style="color:#4b5563;margin:0 0 12px;line-height:1.6;font-size:14px;background:#f9fafb;border-radius:10px;padding:10px 12px;">${escapeEmailHtml(note)}</p>` : ""}
    <p style="text-align:center;margin:20px 0;">
      <a href="${escapeEmailHtml(ctaUrl)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:600;">${escapeEmailHtml(ctaLabel)}</a>
    </p>
    <p style="color:#6b7280;margin:0 0 12px;line-height:1.5;font-size:13px;text-align:center;">Dacă nu ești autentificat, te vom ruga mai întâi să intri în cont, apoi ajungi direct la activare.</p>
    ${helpHtml ? P(helpHtml) : ""}
    <p style="color:#374151;margin:0;line-height:1.6;">Echipa ${BRAND_NAME}</p>
  </div>
  ${
    unsubscribeUrl
      ? `<p style="color:#9ca3af;font-size:12px;line-height:1.5;text-align:center;margin:14px 0 0;">Primești acest email pentru că ai un cont de vânzător pe ${BRAND_NAME} și ai acceptat să primești noutăți și oferte. <a href="${escapeEmailHtml(unsubscribeUrl)}" style="color:#6b7280;">Dezabonează-te</a> de la emailurile de acest tip.</p>`
      : ""
  }
</div>`.trim();

  const strip = (s) => s.replace(/<[^>]+>/g, "");
  const text = [
    greeting,
    "",
    ...paragraphs.flatMap((p) => [strip(p), ""]),
    ...(note ? [note, ""] : []),
    `${ctaLabel}: ${ctaUrl}`,
    "Dacă nu ești autentificat, te vom ruga mai întâi să intri în cont, apoi ajungi direct la activare.",
    "",
    ...(helpText ? [helpText, ""] : []),
    `Echipa ${BRAND_NAME}`,
    ...(unsubscribeUrl ? ["", `Dezabonare: ${unsubscribeUrl}`] : []),
  ].join("\n");

  return { subject, preheader, html, text, ctaUrl };
}

// linkul de dezabonare (categoria „marketing”): mereu către /api/unsubscribe (ruta reală);
// null dacă lipsește secretul / baza URL sau, în producție, baza nu e https => emailul NU pleacă
export function artfestFairActivationUnsubscribeUrl(email) {
  return buildApiUnsubscribeUrl(email);
}

export async function sendArtfestFairActivationInviteEmail({
  to,
  userId = null,
  vendorName = "",
  firstName = null,
  campaignKey,
  ctaPath = "/onboarding",
  helpPhoneDisplay = "",
  helpPhoneTel = "",
}) {
  if (!to || !campaignKey) throw new Error("artfest_fair_activation_invite_missing_params");

  // fără link de dezabonare funcțional nu trimitem (preferințele de comunicare trebuie respectate)
  const unsubscribeUrl = artfestFairActivationUnsubscribeUrl(to);
  if (!unsubscribeUrl) throw new Error("unsubscribe_link_unavailable");

  const { subject, html, text } = buildArtfestFairActivationInviteEmail({
    vendorName,
    firstName,
    ctaPath,
    helpPhoneDisplay,
    helpPhoneTel,
    unsubscribeUrl,
  });

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: artfestFairActivationInviteTemplate(campaignKey),
    userId,
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: { ...AUTO_HEADERS, "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    },
  });
}

export async function sendDepositRequestedEmail({
  to,
  userId = null,
  orderId,
  orderNumber,
  customerName,
  vendorName,
  depositPercent,
  depositAmount,
  remainingCodAmount,
  expiresAt,
  currency = "RON",
  actionUrl = null,
}) {
  if (
    !to ||
    !orderId
  ) {
    return;
  }

  const displayNo =
    orderNumber ||
    orderId;

  const depositLabel =
    formatMoney(
      depositAmount,
      currency
    );

  const remainingLabel =
    remainingCodAmount != null
      ? formatMoney(
          remainingCodAmount,
          currency
        )
      : null;

  const expiresLabel =
    expiresAt
      ? new Intl.DateTimeFormat(
          "ro-RO",
          {
            dateStyle: "medium",
            timeStyle: "short",
          }
        ).format(
          new Date(
            expiresAt
          )
        )
      : null;

const orderLink =
  actionUrl ||
  (
    APP_URL
      ? `${APP_URL}/comanda/${encodeURIComponent(
          orderId
        )}#avans`
      : null
  );

  const subject =
    `Avans solicitat pentru comanda #${displayNo} - ${BRAND_NAME}`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img
      src="${EMAIL_LOGO_URL}"
      alt="${BRAND_NAME} logo"
      width="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;"
    >
  </div>

  <div style="background:#ffffff;border-radius:14px;padding:22px;border:1px solid #e5e7eb;">
    <h2 style="color:#111827;margin:0 0 12px;">
      Ai un avans de achitat
    </h2>

    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">
      Bună, <strong>${customerName || "client"}</strong>,
    </p>

    <p style="color:#374151;margin:0 0 16px;line-height:1.6;">
      ${
        vendorName
          ? `Artizanul <strong>${vendorName}</strong>`
          : "Artizanul"
      } a solicitat un avans pentru comanda
      <strong>#${displayNo}</strong>.
    </p>

    <div
      style="
        background:#fff8e8;
        border:1px solid #f3d48a;
        border-radius:12px;
        padding:16px;
        margin:16px 0;
      "
    >
      <div style="margin-bottom:8px;color:#374151;">
        <strong>Avans solicitat:</strong>
        ${depositLabel}
        ${
          depositPercent != null
            ? ` (${depositPercent}%)`
            : ""
        }
      </div>

      ${
        remainingLabel
          ? `
            <div style="margin-bottom:8px;color:#374151;">
              <strong>Rest de achitat la livrare:</strong>
              ${remainingLabel}
            </div>
          `
          : ""
      }

      ${
        expiresLabel
          ? `
            <div style="color:#374151;">
              <strong>Poți achita avansul până la:</strong>
              ${expiresLabel}
            </div>
          `
          : ""
      }
    </div>

    <p style="color:#374151;margin:0 0 16px;line-height:1.6;">
      Pentru a continua, deschide comanda și achită avansul online.
    </p>

    ${
      orderLink
        ? `
          <p style="text-align:center;margin:24px 0 12px;">
            <a
              href="${orderLink}"
              style="
                background:#6f4e43;
                color:#ffffff;
                padding:13px 22px;
                border-radius:10px;
                text-decoration:none;
                font-weight:700;
                display:inline-block;
              "
            >
              Vezi și achită avansul
            </a>
          </p>

          <p style="color:#6b7280;font-size:12px;text-align:center;margin:0;">
            Dacă butonul nu funcționează, accesează:
            <a href="${orderLink}">
              ${orderLink}
            </a>
          </p>
        `
        : ""
    }
  </div>

  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:20px 0 0;">
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>
`.trim();

  const text = [
    `Bună, ${customerName || "client"},`,
    "",
    `${vendorName || "Artizanul"} a solicitat un avans pentru comanda #${displayNo}.`,
    `Avans solicitat: ${depositLabel}${
      depositPercent != null
        ? ` (${depositPercent}%)`
        : ""
    }`,
    remainingLabel
      ? `Rest de achitat la livrare: ${remainingLabel}`
      : "",
    expiresLabel
      ? `Avansul poate fi achitat până la: ${expiresLabel}`
      : "",
    "",
    orderLink
      ? `Vezi și achită avansul: ${orderLink}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey:
      "noreply",

    to,

    subject,

    template:
      "deposit_requested",

    userId,

    orderId,

    toName:
      customerName ||
      null,

    mailOptions: {
      ...senderEnvelope(
        "noreply"
      ),

      to,

      subject,
      html,
      text,

      headers:
        AUTO_HEADERS,
    },
  });
}

/* ============================================================
   GUEST PAYMENT REMINDER (comandă guest CARD neplătită)

   Trimis de src/jobs/guestPaymentReminderJob.js - o singură dată
   per comandă (dedup pe Order.guestPaymentReminderSentAt).
============================================================ */

/*
 * Reamintire plată CARD nefinalizată (guestPaymentReminderJob).
 * Guest: link cu paymentToken. Client cu cont (accountOrder): pagina
 * comenzii din cont (template separat). payUntil = termenul după care comanda expiră
 * (doar când regula de expirare e activă pentru comandă).
 */
export async function sendGuestPaymentReminderEmail({
  to,
  userId = null,
  orderId,
  orderNumber,
  customerName,
  total,
  currency = "RON",
  paymentToken = null,
  accountOrder = false,
  payUntil = null,
}) {
  if (
    !to ||
    !orderId ||
    (!paymentToken && !accountOrder)
  ) {
    return;
  }

  const payUntilLabel = payUntil ? formatBucharestDateTime(payUntil) : null;

  const displayNo =
    orderNumber ||
    orderId;

  const totalLabel =
    formatMoney(
      total,
      currency
    );

  const orderLink =
    !APP_URL
      ? null
      : accountOrder
      ? `${APP_URL}/comanda/${encodeURIComponent(orderId)}`
      : `${APP_URL}/comanda-guest/${encodeURIComponent(
          orderId
        )}?paymentToken=${encodeURIComponent(
          paymentToken
        )}`;

  const subject =
    `Plata pentru comanda #${displayNo} nu a fost finalizată - ${BRAND_NAME}`;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img
      src="${EMAIL_LOGO_URL}"
      alt="${BRAND_NAME} logo"
      width="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;"
    >
  </div>

  <div style="background:#ffffff;border-radius:14px;padding:22px;border:1px solid #e5e7eb;">
    <h2 style="color:#111827;margin:0 0 12px;">
      Plata comenzii tale nu a fost finalizată
    </h2>

    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">
      Bună, <strong>${customerName || "client"}</strong>,
    </p>

    <p style="color:#374151;margin:0 0 16px;line-height:1.6;">
      Am observat că plata cu cardul pentru comanda
      <strong>#${displayNo}</strong> nu a fost finalizată. Comanda ta
      este păstrată, dar nu va putea fi procesată până la finalizarea
      plății.
    </p>

    <div
      style="
        background:#fff8e8;
        border:1px solid #f3d48a;
        border-radius:12px;
        padding:16px;
        margin:16px 0;
      "
    >
      <div style="color:#374151;">
        <strong>Total de achitat:</strong>
        ${totalLabel}
      </div>
    </div>

    <p style="color:#374151;margin:0 0 16px;line-height:1.6;">
      ${
        payUntilLabel
          ? `Poți finaliza plata în siguranță până la <strong>${payUntilLabel}</strong>, folosind butonul de mai jos. După această oră, comanda se anulează automat dacă plata nu a fost finalizată.`
          : "Poți finaliza plata în siguranță, oricând, folosind butonul de mai jos."
      }
    </p>

    ${
      orderLink
        ? `
          <p style="text-align:center;margin:24px 0 12px;">
            <a
              href="${orderLink}"
              style="
                background:#6f4e43;
                color:#ffffff;
                padding:13px 22px;
                border-radius:10px;
                text-decoration:none;
                font-weight:700;
                display:inline-block;
              "
            >
              Finalizează plata
            </a>
          </p>

          <p style="color:#6b7280;font-size:12px;text-align:center;margin:0;">
            Dacă butonul nu funcționează, accesează:
            <a href="${orderLink}">
              ${orderLink}
            </a>
          </p>
        `
        : ""
    }
  </div>

  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:20px 0 0;">
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>
`.trim();

  const text = [
    `Bună, ${customerName || "client"},`,
    "",
    `Plata cu cardul pentru comanda #${displayNo} nu a fost finalizată.`,
    `Total de achitat: ${totalLabel}`,
    payUntilLabel
      ? `Poți finaliza plata până la ${payUntilLabel}. După această oră, comanda se anulează automat dacă plata nu a fost finalizată.`
      : "",
    "",
    orderLink
      ? `Finalizează plata: ${orderLink}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey:
      "noreply",

    to,

    subject,

    template:
      accountOrder
        ? "card_payment_reminder"
        : "guest_payment_reminder",

    userId,

    orderId,

    toName:
      customerName ||
      null,

    mailOptions: {
      ...senderEnvelope(
        "noreply"
      ),

      to,

      subject,
      html,
      text,

      headers:
        AUTO_HEADERS,
    },
  });
}

function paymentEmailShell({ title, bodyHtml, orderLink, buttonLabel }) {
  return `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border-radius:14px;padding:22px;border:1px solid #e5e7eb;">
    <h2 style="color:#111827;margin:0 0 12px;">${title}</h2>
    ${bodyHtml}
    ${
      orderLink
        ? `<p style="text-align:center;margin:24px 0 12px;">
             <a href="${orderLink}" style="background:#4b5563;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">${buttonLabel}</a>
           </p>
           <p style="color:#6b7280;font-size:12px;text-align:center;margin:0;">
             Dacă butonul nu funcționează, accesează: <a href="${orderLink}">${orderLink}</a>
           </p>`
        : ""
    }
  </div>
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:20px 0 0;">
    Acest email a fost generat automat de ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.
  </p>
</div>`.trim();
}

function paymentEmailCustomerName(order) {
  const address = order?.shippingAddress || {};
  return (
    order?.customerName ||
    address.name ||
    `${address.lastName || ""} ${address.firstName || ""}`.trim() ||
    "client"
  );
}

/*
 * Comandă CARD anulată automat pentru că plata nu a fost finalizată la
 * termen (services/cardPaymentExpiry.js). Se trimite doar după ce Stripe a
 * confirmat că nu există nicio plată reușită sau în curs pentru comandă.
 */
export async function sendCardPaymentExpiredEmail({ to, order, userId = null, brand = null }) {
  if (!to || !order) return;

  const store = ownStoreOf(brand);
  const displayNo = order.orderNumber || order.id;
  const customerName = paymentEmailCustomerName(order);
  const total = formatMoney(order.total || 0, order.currency || "RON");
  // site propriu: fără linkuri spre marketplace
  const orderLink = store ? null : APP_URL ? (order.userId ? `${APP_URL}/comenzile-mele?order=${encodeURIComponent(order.id)}` : APP_URL) : null;
  const subject = `Comanda #${displayNo} a expirat - ${store || BRAND_NAME}`;

  const shell = store ? ({ title, bodyHtml }) => ownStoreEmailHtml({ store, title, bodyHtml }) : paymentEmailShell;
  const html = shell({
    title: "Comanda ta a expirat",
    bodyHtml: `
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">Bună, <strong>${customerName}</strong>,</p>
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">
      Comanda <strong>#${displayNo}</strong> (total ${total}) a fost anulată automat, pentru că plata cu cardul
      nu a fost finalizată în 2 ore de la plasarea comenzii.
    </p>
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">
      Nu am înregistrat nicio plată finalizată pentru această comandă, așa că nu ai nimic de achitat.
      Dacă îți dorești în continuare produsele, poți plasa o comandă nouă.
    </p>`,
    orderLink,
    buttonLabel: order.userId ? "Vezi comenzile tale" : `Mergi la ${BRAND_NAME}`,
  });

  const text = [
    `Bună, ${customerName},`,
    "",
    `Comanda #${displayNo} (total ${total}) a fost anulată automat, pentru că plata cu cardul nu a fost finalizată în 2 ore de la plasarea comenzii.`,
    "Nu am înregistrat nicio plată finalizată pentru această comandă, așa că nu ai nimic de achitat.",
    orderLink ? `${orderLink}` : "",
    store ? ownStoreFooter(store) : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "card_payment_expired",
    userId,
    orderId: order.id,
    toName: customerName,
    mailOptions: { ...senderEnvelope("noreply"), ...(store ? ownStoreFrom(store) : {}), to, subject, html, text, headers: AUTO_HEADERS },
  });
}

/**
 * ✉️ Plata cu cardul confirmată de Stripe, DOAR pentru comenzile de pe site-ul propriu al unui magazin (pe
 * marketplace confirmarea pleacă la plasare). O singură dată per comandă (id fix în EmailLog). Identitatea
 * magazinului, fără linkuri spre marketplace; Artfest apare doar ca operator al plății.
 */
export async function sendOwnStorePaymentConfirmedEmail({ to, order, brand }) {
  const store = ownStoreOf(brand);
  if (!to || !order || !store) return null;

  const no = order.orderNumber || order.id;
  const customerName = paymentEmailCustomerName(order);
  const total = formatMoney(order.total || 0, order.currency || "RON");
  const subject = `Plata pentru comanda #${no} a fost confirmată - ${store}`;
  const lines = [
    `Am primit plata de ${total} pentru comanda #${no}. Mulțumim!`,
    `${store} pregătește comanda și te anunță când este trimisă.`,
    `Plata a fost procesată prin platforma ${BRAND_NAME}; pe extrasul de cont poate apărea numele ${BRAND_NAME}.`,
  ];

  const logId = `order-paid-ownstore-${order.id}`;
  const log = { userId: null, toEmail: to, toName: customerName, senderKey: "noreply", template: "order_paid_own_store", subject, orderId: order.id };
  if (!(await claimEmailOnce({ id: logId, ...log }))) return null;

  return sendMailLogged({
    ...log,
    to,
    logId,
    idempotencyKey: logId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      ...ownStoreFrom(store),
      to,
      subject,
      html: ownStoreEmailHtml({
        store,
        title: "Plata ta a fost confirmată",
        bodyHtml: [`Bună, ${escapeEmailHtml(customerName)},`, ...lines.map(escapeEmailHtml)]
          .map((line) => `<p style="color:#374151;margin:0 0 12px;line-height:1.6;">${line}</p>`)
          .join("\n"),
      }),
      text: [`Bună, ${customerName},`, "", ...lines, "", ownStoreFooter(store)].join("\n"),
      headers: AUTO_HEADERS,
    },
  });
}

const EMAIL_CLAIM_STALE_MS = 10 * 60 * 1000;

/**
 * Rezervă un email care trebuie trimis o singură dată, chiar dacă webhookul și cererea ajung simultan sau
 * evenimentul se repetă: id-ul din EmailLog e unic. Se reia doar dacă trimiterea a eșuat sau s-a întrerupt.
 */
async function claimEmailOnce(data) {
  try {
    await prisma.emailLog.create({ data: { ...data, status: "QUEUED" }, select: { id: true } });
    return true;
  } catch (error) {
    if (error?.code !== "P2002") throw error;
  }
  const staleBefore = new Date(Date.now() - EMAIL_CLAIM_STALE_MS);
  const { count } = await prisma.emailLog.updateMany({
    where: { id: data.id, OR: [{ status: "FAILED" }, { status: "QUEUED", createdAt: { lt: staleBefore } }] },
    data: { status: "QUEUED", createdAt: new Date() },
  });
  return count === 1;
}

const REFUND_EMAILS = {
  pending: (amount, no) => ({
    subject: `Rambursare în curs pentru comanda #${no}`,
    title: "Rambursarea ta este în curs",
    lines: [
      `Am inițiat rambursarea sumei de ${amount} pentru comanda #${no}, pe cardul folosit la plată. Rambursarea nu este încă finalizată.`,
      "Îți scriem din nou când este confirmată. Nu trebuie să faci nimic.",
    ],
  }),
  succeeded: (amount, no) => ({
    subject: `Rambursare confirmată pentru comanda #${no}`,
    title: "Plata ta a fost rambursată",
    lines: [
      `Rambursarea sumei de ${amount} pentru comanda #${no} a fost confirmată.`,
      "Banii ajung pe cardul folosit la plată în funcție de banca emitentă, de obicei în 5–10 zile lucrătoare.",
    ],
  }),
  failed: (amount, no, store = null) => ({
    subject: `Rambursarea pentru comanda #${no} nu a fost finalizată`,
    title: "Rambursarea nu a putut fi finalizată",
    lines: [
      `Rambursarea sumei de ${amount} pentru comanda #${no} nu a putut fi finalizată, deci banii nu ajung pe card prin această operațiune.`,
      store
        ? `Echipa ${BRAND_NAME}, care procesează plățile pentru ${store}, verifică situația și te contactează. Nu trebuie să faci nicio plată.`
        : "Echipa Artfest verifică situația și te contactează. Nu trebuie să faci nicio plată.",
    ],
  }),
};

/**
 * Rambursarea integrală a unei comenzi plătite cu cardul, câte un email pentru fiecare stare confirmată de
 * Stripe: "pending" | "succeeded" | "failed". `refundKey` = id-ul rambursării; `late` = plată ajunsă după
 * anularea comenzii.
 */
export async function sendOrderRefundEmail({ to, order, state, amountCents, refundKey, late = false, userId = null, brand = null }) {
  if (!to || !order || !REFUND_EMAILS[state]) return null;

  const logIdOf = (name) => `order-refund-${refundKey}-${name}`;
  const sent = (names) => prisma.emailLog.findFirst({ where: { id: { in: names.map(logIdOf) } }, select: { id: true } });
  // „în curs” nu pleacă după rezultat; eșecul se anunță doar cui i s-a spus că primește banii
  if (state === "pending" && (await sent(["succeeded", "failed"]))) return null;
  if (state === "failed" && !(await sent(["pending", "succeeded"]))) return null;

  const store = ownStoreOf(brand);
  const customerName = paymentEmailCustomerName(order);
  const amount = formatMoney(Number(amountCents || 0) / 100, order.currency || "RON");
  const content = REFUND_EMAILS[state](amount, order.orderNumber || order.id, store);
  const subject = `${content.subject} - ${store || BRAND_NAME}`;
  const lines = late ? ["Plata cu cardul a ajuns după ce comanda fusese anulată, așa că nu a fost procesată.", ...content.lines] : content.lines;

  const logId = logIdOf(state);
  const log = { userId, toEmail: to, toName: customerName, senderKey: "noreply", template: `order_refund_${state}`, subject, orderId: order.id };
  if (!(await claimEmailOnce({ id: logId, ...log }))) return null;

  return sendMailLogged({
    ...log,
    to,
    logId,
    idempotencyKey: logId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      ...(store ? ownStoreFrom(store) : {}),
      to,
      subject,
      html: (store ? ({ title, bodyHtml }) => ownStoreEmailHtml({ store, title, bodyHtml }) : paymentEmailShell)({
        title: content.title,
        bodyHtml: [`Bună, <strong>${store ? escapeEmailHtml(customerName) : customerName}</strong>,`, ...lines]
          .map((line) => `<p style="color:#374151;margin:0 0 12px;line-height:1.6;">${line}</p>`)
          .join("\n"),
        orderLink: !store && APP_URL && order.userId ? `${APP_URL}/comenzile-mele?order=${encodeURIComponent(order.id)}` : null,
        buttonLabel: "Vezi comenzile tale",
      }),
      text: [`Bună, ${customerName},`, "", ...lines, store ? ownStoreFooter(store) : ""].filter((l, i) => l || i === 1).join("\n"),
      headers: { ...AUTO_HEADERS, "X-Artfest-Refund": String(refundKey) },
    },
  });
}

export async function sendVendorDepositPaidEmail({
  to,
  userId = null,
  vendorName,
  orderId,
  orderNumber,
  depositAmount,
  remainingCodAmount = null,
  stripeFeeNet = null,
  transferredAmount = null,
  currency = "RON",
}) {
  if (
    !to ||
    !orderId
  ) {
    return;
  }

  const displayNo =
    orderNumber ||
    orderId;

  const depositLabel =
    formatMoney(
      depositAmount,
      currency
    );

  const remainingLabel =
    remainingCodAmount != null
      ? formatMoney(
          remainingCodAmount,
          currency
        )
      : null;

  const stripeFeeLabel =
    stripeFeeNet != null
      ? formatMoney(
          stripeFeeNet,
          currency
        )
      : null;

  const transferredLabel =
    transferredAmount != null
      ? formatMoney(
          transferredAmount,
          currency
        )
      : null;

  const orderLink =
    APP_URL
      ? `${APP_URL}/vendor/orders?order=${encodeURIComponent(
          orderId
        )}`
      : null;

  const subject =
    `Avans achitat pentru comanda #${displayNo} - ${BRAND_NAME}`;

  const html = `
<div
  style="
    font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;
    max-width:640px;
    margin:auto;
    padding:20px;
    background:#f9fafb;
    border-radius:12px;
  "
>
  <div
    style="
      text-align:center;
      margin-bottom:20px;
    "
  >
    <img
      src="${EMAIL_LOGO_URL}"
      alt="${BRAND_NAME} logo"
      width="120"
      style="
        display:block;
        margin:0 auto;
        border:0;
        outline:none;
        text-decoration:none;
        max-width:120px;
        height:auto;
      "
    >
  </div>

  <div
    style="
      background:#ffffff;
      border-radius:14px;
      padding:22px;
      border:1px solid #e5e7eb;
    "
  >
    <h2
      style="
        color:#111827;
        margin:0 0 12px;
      "
    >
      Avansul a fost achitat ✓
    </h2>

    <p
      style="
        color:#374151;
        margin:0 0 12px;
        line-height:1.6;
      "
    >
      Bună,
      <strong>${vendorName || "Artizan"}</strong>,
    </p>

    <p
      style="
        color:#374151;
        margin:0 0 16px;
        line-height:1.6;
      "
    >
      Clientul a achitat avansul pentru comanda
      <strong>#${displayNo}</strong>.
      Poți începe pregătirea comenzii.
    </p>

    <div
      style="
        background:#ecfdf3;
        border:1px solid #a7f3d0;
        border-radius:12px;
        padding:16px;
        margin:16px 0;
      "
    >
      <div
        style="
          margin-bottom:8px;
          color:#166534;
        "
      >
        <strong>
          Avans achitat:
        </strong>

        ${depositLabel}
      </div>

      ${
        remainingLabel
          ? `
            <div
              style="
                margin-bottom:8px;
                color:#374151;
              "
            >
              <strong>
                Rest de încasat la livrare:
              </strong>

              ${remainingLabel}
            </div>
          `
          : ""
      }

      ${
        transferredLabel
          ? `
            <div
              style="
                margin-bottom:8px;
                color:#374151;
              "
            >
              <strong>
                Transfer către contul tău Stripe:
              </strong>

              ${transferredLabel}
            </div>
          `
          : ""
      }

      ${
        stripeFeeLabel
          ? `
            <div
              style="
                color:#6b7280;
                font-size:13px;
              "
            >
              Taxă procesare Stripe:
              ${stripeFeeLabel}
            </div>
          `
          : ""
      }
    </div>

    <p
      style="
        color:#374151;
        margin:0 0 16px;
        line-height:1.6;
      "
    >
      Suma achitată de client a fost procesată,
      iar partea aferentă ție a fost transferată
      către contul tău Stripe Connect.
    </p>

    ${
      orderLink
        ? `
          <p
            style="
              text-align:center;
              margin:24px 0 12px;
            "
          >
            <a
              href="${orderLink}"
              style="
                background:#6f4e43;
                color:#ffffff;
                padding:13px 22px;
                border-radius:10px;
                text-decoration:none;
                font-weight:700;
                display:inline-block;
              "
            >
              Vezi comanda
            </a>
          </p>
        `
        : ""
    }
  </div>

  <p
    style="
      font-size:12px;
      color:#9ca3af;
      text-align:center;
      margin:20px 0 0;
    "
  >
    Acest email a fost generat automat de ${BRAND_NAME}.
  </p>
</div>
`.trim();

  const text = [
    `Bună, ${vendorName || "Artizan"},`,
    "",
    `Avansul pentru comanda #${displayNo} a fost achitat.`,
    `Avans achitat: ${depositLabel}`,
    remainingLabel
      ? `Rest de încasat la livrare: ${remainingLabel}`
      : "",
    transferredLabel
      ? `Transfer către contul tău Stripe: ${transferredLabel}`
      : "",
    stripeFeeLabel
      ? `Taxă Stripe: ${stripeFeeLabel}`
      : "",
    "",
    "Poți începe pregătirea comenzii.",
    orderLink
      ? `Vezi comanda: ${orderLink}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendMailLogged({
    senderKey:
      "noreply",

    to,

    subject,

    template:
      "vendor_deposit_paid",

    userId,

    orderId,

    toName:
      vendorName ||
      null,

    mailOptions: {
      ...senderEnvelope(
        "noreply"
      ),

      to,

      subject,

      html,

      text,

      headers:
        AUTO_HEADERS,
    },
  });
}

/* ============================================================
   INFLUENCER INVITATION (sender: no-reply@)

   Invitația NU afișează:
   - referralCode
   - cod influencer
   - remunerație
   - comision

   Condițiile comerciale pot fi stabilite ulterior
   din admin după activarea contului.
============================================================ */

export async function sendInfluencerInviteEmail({
  to,
  name,
  firstName,
  inviteUrl,
  expiresAt,
}) {
  if (!to || !inviteUrl) {
    return;
  }

  /* =========================================================
     HELPERS
  ========================================================= */

  function escapeHtml(value = "") {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  /*
   * Salutul din email trebuie să fie pe prenume ("Bună, Dora,"), nu pe
   * numele complet ("Bună, Dora Popescu,") - vezi raportul de
   * standardizare Prenume/Nume. `firstName` vine explicit de la
   * apelant (adminInfluencersRoutes.js) - deja calculat corect acolo
   * (firstName real sau derivat best-effort din `name`-ul legacy).
   */
  const safeName =
    escapeHtml(
      firstName ||
        name ||
        "creator"
    );

  const safeInviteUrl =
    escapeHtml(
      inviteUrl
    );

  /* =========================================================
     EXPIRARE
  ========================================================= */

  let expiresLabel =
    "";

  if (expiresAt) {
    try {
      expiresLabel =
        new Intl.DateTimeFormat(
          "ro-RO",
          {
            dateStyle:
              "long",

            timeStyle:
              "short",
          }
        ).format(
          new Date(
            expiresAt
          )
        );
    } catch {
      expiresLabel =
        "";
    }
  }

  /* =========================================================
     SUBJECT
  ========================================================= */

  const subject =
    `Invitația ta în programul de influenceri ${BRAND_NAME}`;

  /* =========================================================
     HTML
  ========================================================= */

  const html = `
<div
  style="
    font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;
    max-width:640px;
    margin:auto;
    padding:20px;
    background:#f9fafb;
    border-radius:12px;
  "
>
  <div
    style="
      text-align:center;
      margin-bottom:20px;
    "
  >
    <img
      src="${EMAIL_LOGO_URL}"
      alt="${BRAND_NAME} logo"
      width="120"
      style="
        display:block;
        margin:0 auto;
        border:0;
        outline:none;
        text-decoration:none;
        max-width:120px;
        height:auto;
      "
    >
  </div>

  <div
    style="
      background:#ffffff;
      border-radius:14px;
      padding:24px;
      border:1px solid #e5e7eb;
    "
  >
    <div
      style="
        display:inline-block;
        padding:6px 10px;
        margin-bottom:16px;
        border-radius:999px;
        background:#f5f1ef;
        color:#6f4e43;
        font-size:12px;
        font-weight:700;
      "
    >
      Invitație privată ${BRAND_NAME}
    </div>

    <h2
      style="
        color:#111827;
        margin:0 0 14px;
        font-size:22px;
      "
    >
      Bună, ${safeName}! 👋
    </h2>

    <p
      style="
        color:#374151;
        margin:0 0 14px;
        line-height:1.65;
      "
    >
      Ai fost invitată să faci parte din
      <strong> programul de influenceri ${BRAND_NAME}</strong>.
    </p>

    <p
      style="
        color:#374151;
        margin:0 0 14px;
        line-height:1.65;
      "
    >
      Ne dorim să construim colaborări prin care creatorii de conținut
      să poată descoperi și promova produse și creatori din comunitatea
      ${BRAND_NAME}.
    </p>

    <p
      style="
        color:#374151;
        margin:0 0 18px;
        line-height:1.65;
      "
    >
      După activarea contului vei avea acces la dashboardul tău,
      unde vei putea găsi linkul personal de promovare,
      activitatea generată și informațiile relevante despre colaborarea ta.
    </p>

    <div
      style="
        background:#f8f6f4;
        border:1px solid #eadfd9;
        border-radius:12px;
        padding:16px;
        margin:18px 0;
      "
    >
      <p
        style="
          margin:0;
          color:#374151;
          line-height:1.65;
        "
      >
        <strong>Cum începi?</strong><br>
        Deschide invitația de mai jos și creează-ți contul de influencer.
        După activare vei putea accesa spațiul tău dedicat din ${BRAND_NAME}.
      </p>
    </div>

    <p
      style="
        color:#374151;
        margin:0 0 18px;
        line-height:1.65;
      "
    >
      Pentru a începe, folosește invitația privată de mai jos.
    </p>

    <p
      style="
        text-align:center;
        margin:26px 0 18px;
      "
    >
      <a
        href="${safeInviteUrl}"
        style="
          display:inline-block;
          background:#6f4e43;
          color:#ffffff;
          padding:13px 22px;
          border-radius:10px;
          text-decoration:none;
          font-weight:700;
        "
      >
        Acceptă invitația
      </a>
    </p>

    ${
      expiresLabel
        ? `
          <p
            style="
              margin:0 0 12px;
              color:#6b7280;
              text-align:center;
              font-size:13px;
              line-height:1.5;
            "
          >
            Invitația este valabilă până la
            <strong>
              ${escapeHtml(
                expiresLabel
              )}
            </strong>.
          </p>
        `
        : ""
    }

    <p
      style="
        margin:18px 0 4px;
        color:#6b7280;
        font-size:12px;
        line-height:1.5;
        text-align:center;
      "
    >
      Dacă butonul nu funcționează, copiază linkul:
    </p>

    <p
      style="
        margin:0;
        text-align:center;
        word-break:break-all;
        font-size:12px;
      "
    >
      <a
        href="${safeInviteUrl}"
        style="
          color:#6f4e43;
        "
      >
        ${safeInviteUrl}
      </a>
    </p>
  </div>

  <p
    style="
      margin:20px 0 0;
      color:#9ca3af;
      text-align:center;
      font-size:12px;
      line-height:1.5;
    "
  >
    Ai primit acest email deoarece ai fost invitată
    direct în programul de influenceri ${BRAND_NAME}.
  </p>

  <p
    style="
      margin:6px 0 0;
      color:#9ca3af;
      text-align:center;
      font-size:12px;
    "
  >
    Acest mesaj a fost generat automat.
  </p>
</div>
`.trim();

  /* =========================================================
     TEXT FALLBACK
  ========================================================= */

  const text = [
    `Bună, ${name || "creator"}!`,
    "",

    `Ai fost invitată să faci parte din programul de influenceri ${BRAND_NAME}.`,
    "",

    `După activarea contului vei avea acces la dashboardul tău, unde vei găsi linkul personal de promovare și informațiile despre colaborarea ta.`,
    "",

    "Pentru a începe, creează-ți contul folosind invitația privată:",
    inviteUrl,
    "",

    expiresLabel
      ? `Invitația este valabilă până la ${expiresLabel}.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  /* =========================================================
     SEND
  ========================================================= */

  return sendMailLogged({
    senderKey:
      "noreply",

    to,

    subject,

    template:
      "influencer_invitation",

    toName:
      name ||
      null,

    mailOptions: {
      ...senderEnvelope(
        "noreply"
      ),

      to,

      subject,

      html,

      text,

      headers:
        AUTO_HEADERS,
    },
  });
}
/* ============================================================
   CONFORMITATE INFLUENCER (gate manual, ex. acord părinte/tutore)
   (sender: noreply@) - tranzacțional, FĂRĂ date sensibile (fără data
   nașterii, telefon, relație). Vezi services/influencerComplianceGate.js.
============================================================ */

export function formatComplianceDateTimeRo(value) {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("ro-RO", {
    timeZone: "Europe/Bucharest",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function complianceEmailLayout({ heading, paragraphs = [], cta = null }) {
  const url = cta ? safeEmailUrl(cta.url) : "";
  return `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120"
      style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:22px;">
    <h2 style="color:#111827;margin:0 0 12px;font-size:20px;">${escapeEmailHtml(heading)}</h2>
    ${paragraphs
      .filter(Boolean)
      .map((p) => `<p style="color:#374151;margin:0 0 12px;line-height:1.5;">${escapeEmailHtml(p)}</p>`)
      .join("\n    ")}
    ${
      url
        ? `<p style="text-align:center;margin:18px 0 8px;">
             <a href="${escapeEmailHtml(url)}" style="background:#6f4e43;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">
               ${escapeEmailHtml(cta.label)}
             </a>
           </p>
           <p style="color:#6b7280;font-size:13px;margin:8px 0 0;text-align:center;word-break:break-all;">
             Sau accesează linkul: <a href="${escapeEmailHtml(url)}" style="color:#4b5563;">${escapeEmailHtml(url)}</a>
           </p>`
        : ""
    }
  </div>
  <hr style="margin:30px 0;border:none;border-top:1px solid #e5e7eb;">
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:0;">
    Acest email a fost generat automat de ${BRAND_NAME}. Te rugăm să nu răspunzi la acest mesaj.
  </p>
</div>`.trim();
}

const COMPLIANCE_PUBLIC_BASE_URL = APP_URL || "https://www.artfest.ro";
// fluxul de conformitate (întrebări / retragerea acordului) merge la suport
const COMPLIANCE_SUPPORT_EMAIL = "support@artfest.ro";

export function buildInfluencerComplianceRequestEmail({ firstName = null, expiresAt = null } = {}) {
  const name = cleanEmailValue(firstName);
  const deadline = formatComplianceDateTimeRo(expiresAt);
  const link = `${COMPLIANCE_PUBLIC_BASE_URL}/influencer/conformitate`;
  const subject = `Este necesară completarea unui acord pentru contul tău de influencer ${BRAND_NAME}`;
  const paragraphs = [
    name ? `Bună, ${name},` : "Bună,",
    `Pentru a putea continua participarea în programul ${BRAND_NAME}, este necesară completarea formularului de conformitate de către părintele sau tutorele legal.`,
    deadline ? `Formularul poate fi completat până la ${deadline}.` : "",
  ];
  const html = complianceEmailLayout({
    heading: "Completează acordul de conformitate",
    paragraphs,
    cta: { label: "Completează formularul", url: link },
  });
  const text = [...paragraphs.filter(Boolean), `Completează formularul: ${link}`].join("\n\n");
  return { subject, html, text, link };
}

export function buildInfluencerComplianceCompletedEmail({ firstName = null, completedAt = null } = {}) {
  const name = cleanEmailValue(firstName);
  const when = formatComplianceDateTimeRo(completedAt);
  const link = `${COMPLIANCE_PUBLIC_BASE_URL}/influencer`;
  const subject = `Acordul de conformitate ${BRAND_NAME} a fost înregistrat`;
  const paragraphs = [
    name ? `Bună, ${name},` : "Bună,",
    when
      ? `Acordul de conformitate pentru contul tău de influencer a fost înregistrat la ${when}.`
      : "Acordul de conformitate pentru contul tău de influencer a fost înregistrat.",
    "Funcțiile contului sunt din nou disponibile.",
  ];
  const html = complianceEmailLayout({
    heading: "Acordul a fost înregistrat",
    paragraphs,
    cta: { label: "Mergi la dashboard", url: link },
  });
  const text = [...paragraphs, `Dashboard: ${link}`].join("\n\n");
  return { subject, html, text };
}

export function buildGuardianComplianceConfirmationEmail({
  guardianName = null,
  influencerName = null,
  completedAt = null,
} = {}) {
  const guardian = cleanEmailValue(guardianName);
  const influencer = cleanEmailValue(influencerName);
  const when = formatComplianceDateTimeRo(completedAt);
  const subject = `Acordul de conformitate ${BRAND_NAME} a fost înregistrat`;
  const paragraphs = [
    guardian ? `Bună ziua, ${guardian},` : "Bună ziua,",
    [
      "Vă confirmăm că acordul pentru participarea",
      influencer ? ` lui ${influencer}` : "",
      ` la Programul de Influenceri ${BRAND_NAME} a fost înregistrat`,
      when ? ` la data de ${when}.` : ".",
    ].join(""),
    `Pentru întrebări sau pentru retragerea acordului, acolo unde este aplicabil, ne puteți scrie la ${COMPLIANCE_SUPPORT_EMAIL}.`,
  ];
  const html = complianceEmailLayout({ heading: "Acordul a fost înregistrat", paragraphs });
  const text = paragraphs.join("\n\n");
  return { subject, html, text };
}

/**
 * Informativ (nu cere aprobare): datele de plată ale unui influencer minor
 * au fost completate / actualizate. FĂRĂ IBAN complet, CNP/CUI, adresă
 * fiscală sau atașamente - cel mult ultimele 4 caractere din IBAN.
 */
export function buildGuardianPayoutProfileUpdatedEmail({
  guardianName = null,
  influencerName = null,
  changedAt = null,
  ibanLast4 = null,
} = {}) {
  const guardian = cleanEmailValue(guardianName);
  const influencer = cleanEmailValue(influencerName);
  const when = formatComplianceDateTimeRo(changedAt);
  const last4 = /^[A-Z0-9]{4}$/i.test(String(ibanLast4 || "")) ? String(ibanLast4).toUpperCase() : null;
  const subject = `Datele de plată ale contului ${BRAND_NAME} au fost actualizate`;
  const paragraphs = [
    guardian ? `Bună ziua, ${guardian},` : "Bună ziua,",
    `Datele de plată/fiscalizare asociate contului de influencer ${BRAND_NAME}${
      influencer ? ` al lui ${influencer}` : ""
    } au fost completate sau actualizate${when ? ` la data de ${when}` : ""}.`,
    last4 ? `Cont bancar: IBAN care se termină în ${last4}.` : "",
    "Acest mesaj este doar informativ - nu este necesară nicio acțiune din partea dumneavoastră.",
    `Dacă nu recunoașteți această modificare, scrieți-ne la ${COMPLIANCE_SUPPORT_EMAIL}.`,
  ].filter(Boolean);
  const html = complianceEmailLayout({ heading: "Datele de plată au fost actualizate", paragraphs });
  const text = paragraphs.join("\n\n");
  return { subject, html, text };
}

function sendComplianceEmail({ to, toName = null, userId = null, template, content }) {
  if (!to) return null;
  return sendMailLogged({
    senderKey: "noreply",
    to,
    toName,
    subject: content.subject,
    template,
    userId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject: content.subject,
      html: content.html,
      text: content.text,
      headers: AUTO_HEADERS,
    },
  });
}

export async function sendInfluencerComplianceRequestEmail({ to, firstName, expiresAt, gateId, userId = null }) {
  return sendComplianceEmail({
    to,
    userId,
    template: `influencer_compliance_request:${gateId}`,
    content: buildInfluencerComplianceRequestEmail({ firstName, expiresAt }),
  });
}

export async function sendInfluencerComplianceCompletedEmail({ to, firstName, completedAt, gateId, userId = null }) {
  return sendComplianceEmail({
    to,
    userId,
    template: `influencer_compliance_completed:${gateId}`,
    content: buildInfluencerComplianceCompletedEmail({ firstName, completedAt }),
  });
}

export async function sendGuardianComplianceConfirmationEmail({ to, guardianName, influencerName, completedAt, gateId }) {
  return sendComplianceEmail({
    to,
    toName: guardianName || null,
    template: `influencer_compliance_guardian:${gateId}`,
    content: buildGuardianComplianceConfirmationEmail({ guardianName, influencerName, completedAt }),
  });
}

export async function sendGuardianPayoutProfileUpdatedEmail({
  to,
  guardianName,
  influencerName,
  changedAt,
  ibanLast4,
  template,
}) {
  return sendComplianceEmail({
    to,
    toName: guardianName || null,
    template,
    content: buildGuardianPayoutProfileUpdatedEmail({ guardianName, influencerName, changedAt, ibanLast4 }),
  });
}

/* ============================================================
   SECRET SANTA ARTFEST - emailul cu destinatarul (doar expeditorului)
   Nu numește cine îi trimite cadoul acestui participant.
============================================================ */
export function buildSecretSantaAssignmentEmail({ editionTitle, shipByAt, recipient = {}, link }) {
  const e = escapeEmailHtml;
  const deadline = shipByAt
    ? new Date(shipByAt).toLocaleDateString("ro-RO", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Bucharest" })
    : "";
  const addressLine = [recipient.address, recipient.city, recipient.county ? `jud. ${recipient.county}` : "", recipient.postalCode]
    .filter(Boolean)
    .join(", ");
  const subject = "🎁 Secret Santa Artfest: iată cui îi trimiți cadoul";
  const rows = [
    ["Destinatar", recipient.recipientName],
    ["Magazin", recipient.storeName],
    ["Adresă", addressLine],
    ["Telefon pentru curier", recipient.phone],
  ]
    .filter(([, value]) => value)
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 0;color:#6b7280;vertical-align:top;width:40%;">${e(label)}</td><td style="padding:6px 0;color:#111827;font-weight:600;">${e(value)}</td></tr>`
    )
    .join("");

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#fdf6f0;border-radius:12px;">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;border:0;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #f1d9c7;border-radius:14px;padding:22px;">
    <h2 style="color:#9f1239;margin:0 0 12px;font-size:22px;">🎄 ${e(editionTitle || "Secret Santa Artfest")}</h2>
    <p style="color:#374151;margin:0 0 16px;line-height:1.6;">Extragerea a avut loc! Tu pregătești un cadou handmade (50–80 lei) pentru:</p>
    <table style="width:100%;border-collapse:collapse;margin:0 0 16px;font-size:15px;">${rows}</table>
    ${
      recipient.preferences
        ? `<div style="background:#fdf2f8;border-radius:12px;padding:14px 16px;margin:0 0 16px;"><p style="margin:0 0 6px;color:#374151;font-weight:600;">Preferințe</p><p style="margin:0;color:#4b5563;line-height:1.6;white-space:pre-wrap;">${e(recipient.preferences)}</p></div>`
        : ""
    }
    <ul style="margin:0 0 16px;padding-left:20px;color:#374151;line-height:1.7;">
      ${deadline ? `<li>Expediază cadoul până la <strong>${e(deadline)}</strong>.</li>` : ""}
      <li>Alegi curierul și plătești tu transportul, fără ramburs la destinatar.</li>
      <li>După expediere, marchează cadoul ca expediat pe pagina Secret Santa (AWB-ul e opțional).</li>
      <li>Păstrează surpriza: nu-i spune destinatarului că tu ești Secret Santa-ul lui.</li>
    </ul>
    ${
      link
        ? `<p style="text-align:center;margin:24px 0 8px;"><a href="${e(link)}" style="display:inline-block;background:#9f1239;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;">Deschide Secret Santa</a></p>`
        : ""
    }
    <p style="color:#6b7280;margin:16px 0 0;font-size:12px;line-height:1.5;">Datele de livrare îți sunt trimise doar pentru expedierea cadoului. Te rugăm să nu le folosești în alt scop și să nu le distribui.</p>
  </div>
</div>`.trim();

  const text = [
    editionTitle || "Secret Santa Artfest",
    "",
    "Extragerea a avut loc! Tu pregătești un cadou handmade (50–80 lei) pentru:",
    recipient.recipientName ? `Destinatar: ${recipient.recipientName}` : "",
    recipient.storeName ? `Magazin: ${recipient.storeName}` : "",
    addressLine ? `Adresă: ${addressLine}` : "",
    recipient.phone ? `Telefon pentru curier: ${recipient.phone}` : "",
    recipient.preferences ? `Preferințe: ${recipient.preferences}` : "",
    "",
    deadline ? `Expediază cadoul până la ${deadline}.` : "",
    "Alegi curierul și plătești tu transportul, fără ramburs la destinatar.",
    "După expediere, marchează cadoul ca expediat pe pagina Secret Santa (AWB-ul e opțional).",
    link ? `Secret Santa: ${link}` : "",
    "",
    "Datele de livrare îți sunt trimise doar pentru expedierea cadoului.",
  ]
    .filter((line, index, all) => line || all[index - 1])
    .join("\n");

  return { subject, html, text };
}

export async function sendSecretSantaAssignmentEmail({ to, toName = null, userId = null, idempotencyKey = null, ...content }) {
  if (!to) throw Object.assign(new Error("missing_recipient"), { code: "missing_recipient" });
  const { subject, html, text } = buildSecretSantaAssignmentEmail(content);
  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: "secret_santa_assignment",
    userId,
    toName,
    idempotencyKey,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* ============================================================
   SECRET SANTA - invitația vânzătorilor (trimisă manual din Admin)
   Comunicare promoțională => doar vânzătorilor eligibili cu acord pentru
   noutăți (vezi services/secretSantaInviteService.js), cu link de dezabonare
   + List-Unsubscribe; fără link valid emailul NU pleacă. Emailul de test
   (Admin) e identic, dar are alt template în EmailLog, ca să nu fie confundat
   cu invitația reală la verificarea „deja trimis”.
============================================================ */

export function secretSantaInviteTemplate(campaignKey, { test = false } = {}) {
  return `secret_santa_vendor_invite${test ? "_test" : ""}:${campaignKey}`;
}

export function buildSecretSantaInviteEmail({
  firstName = null,
  vendorName = "",
  drawDateLabel = "5 decembrie 2026",
  budgetLabel = "50–80 lei",
  ctaPath = "/secret-santa",
  unsubscribeUrl = null,
} = {}) {
  const e = escapeEmailHtml;
  const base = APP_URL || "https://www.artfest.ro";
  const safePath = String(ctaPath || "").startsWith("/") ? ctaPath : "/secret-santa";
  const ctaUrl = base + safePath;
  const ctaLabel = "Înscrie-te la Secret Santa";
  const greetingName = String(firstName || vendorName || "").trim();
  const greeting = greetingName ? "Bună, " + greetingName + "," : "Bună,";
  // „5 decembrie 2026” -> „5 decembrie” în subiect
  const drawShort = String(drawDateLabel).replace(/\s+\d{4}$/, "");

  const subject = "🎁 Secret Santa " + BRAND_NAME + " – Înscrie-te până la extragerea din " + drawShort + "!";
  const preheader =
    "Schimb de cadouri între vânzătorii " + BRAND_NAME + ". Extragerea are loc pe " + drawDateLabel + ", buget " + budgetLabel + ".";

  const intro = [
    "Anul acesta organizăm <strong>Secret Santa " + e(BRAND_NAME) + "</strong>, un schimb de cadouri între vânzătorii " +
      e(BRAND_NAME) +
      ": fiecare participant pregătește un cadou pentru un alt creator din comunitate și primește, la rândul lui, un cadou de la un vânzător extras la întâmplare.",
    "Este o ocazie frumoasă să descoperi munca altor creatori, să-i susții și să te bucuri de o surpriză pregătită cu grijă de cineva care știe cât suflet e în fiecare lucru făcut de mână.",
  ];
  const facts = [
    ["📅", "Extragerea", drawDateLabel],
    ["🎁", "Bugetul cadoului", budgetLabel],
    ["✍️", "Înscrierea", "direct din contul tău de vânzător " + BRAND_NAME],
  ];
  const steps = [
    "Te înscrii din platformă, din contul tău de vânzător.",
    "Pe " + drawDateLabel + " facem extragerea și afli prin email cui îi pregătești cadoul.",
    "Pregătești un cadou de " + budgetLabel + " și i-l trimiți creatorului extras.",
  ];

  const FONT = "font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;";
  const P = (inner) => '<p style="color:#374151;margin:0 0 14px;line-height:1.6;font-size:16px;">' + inner + "</p>";
  const factRows = facts
    .map(
      ([icon, label, value]) =>
        '<tr><td style="padding:12px 16px;border-bottom:1px solid #fbe3ec;font-size:15px;line-height:1.5;color:#374151;">' +
        '<span style="font-size:18px;">' + icon + '</span>&nbsp; <strong style="color:#9f1239;">' + e(label) + ":</strong> " + e(value) +
        "</td></tr>"
    )
    .join("");
  const footerNote = unsubscribeUrl
    ? '<p style="color:#9ca3af;font-size:12px;line-height:1.5;margin:0;">Primești acest email pentru că ai un cont de vânzător pe ' +
      e(BRAND_NAME) +
      ' și ai acceptat să primești noutăți. <a href="' + e(unsubscribeUrl) + '" style="color:#6b7280;">Dezabonează-te</a> de la emailurile de acest tip.</p>'
    : "";

  const html = [
    '<!doctype html><html lang="ro"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="x-apple-disable-message-reformatting">',
    "<title>" + e(subject) + "</title></head>",
    '<body style="margin:0;padding:0;background:#fdf6f0;">',
    '<span style="display:none !important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all;">' + e(preheader) + "</span>",
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fdf6f0;">',
    '<tr><td align="center" style="padding:20px 12px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;' + FONT + '">',
    // logo
    '<tr><td align="center" style="padding:0 0 16px;"><img src="' + EMAIL_LOGO_URL + '" alt="' + e(BRAND_NAME) +
      '" width="96" height="96" style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:96px;height:auto;"></td></tr>',
    // antet festiv (culoare plină + gradient unde e suportat)
    '<tr><td style="background:#9f1239;background-image:linear-gradient(135deg,#9f1239 0%,#be123c 55%,#166534 100%);border-radius:16px 16px 0 0;padding:28px 22px;text-align:center;">',
    '<p style="margin:0 0 8px;font-size:28px;line-height:1;">🎄 🎁 ✨</p>',
    '<h1 style="margin:0;color:#ffffff;font-size:26px;line-height:1.25;font-weight:800;' + FONT + '">Secret Santa ' + e(BRAND_NAME) + "</h1>",
    '<p style="margin:8px 0 0;color:#fde7ec;font-size:15px;line-height:1.5;' + FONT + '">Schimbul de cadouri dintre vânzătorii ' + e(BRAND_NAME) + "</p>",
    "</td></tr>",
    // conținut
    '<tr><td style="background:#ffffff;border:1px solid #f1d9c7;border-top:0;border-radius:0 0 16px 16px;padding:24px 22px;">',
    P(e(greeting)),
    ...intro.map((p) => P(p)),
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fdf2f8;border-radius:12px;margin:6px 0 18px;">' + factRows + "</table>",
    '<p style="color:#111827;margin:0 0 8px;font-size:16px;font-weight:700;">Cum funcționează</p>',
    '<ol style="margin:0 0 20px;padding-left:22px;color:#374151;line-height:1.7;font-size:15px;">' +
      steps.map((s) => '<li style="margin:0 0 4px;">' + e(s) + "</li>").join("") +
      "</ol>",
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 18px;"><tr>',
    '<td align="center" style="border-radius:12px;background:#9f1239;">',
    '<a href="' + e(ctaUrl) + '" style="display:inline-block;padding:14px 26px;color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;border-radius:12px;' + FONT + '">' + e(ctaLabel) + "</a>",
    "</td></tr></table>",
    '<p style="color:#6b7280;margin:0 0 18px;line-height:1.5;font-size:13px;text-align:center;">Sau deschide: <a href="' + e(ctaUrl) +
      '" style="color:#9f1239;word-break:break-all;">' + e(ctaUrl) + "</a></p>",
    '<p style="color:#374151;margin:0;line-height:1.6;font-size:16px;">Sărbători cu drag,<br>Echipa ' + e(BRAND_NAME) + "</p>",
    "</td></tr>",
    // footer Artfest
    '<tr><td style="padding:16px 8px 0;text-align:center;">',
    '<p style="color:#9ca3af;font-size:12px;line-height:1.5;margin:0 0 6px;"><a href="' + e(base) + '" style="color:#6b7280;text-decoration:none;font-weight:600;">' +
      e(BRAND_NAME) + "</a> · comunitatea creatorilor de lucruri făcute de mână</p>",
    footerNote,
    "</td></tr>",
    "</table></td></tr></table></body></html>",
  ].join("\n");

  const strip = (s) => s.replace(/<[^>]+>/g, "");
  const text = [
    greeting,
    "",
    ...intro.flatMap((p) => [strip(p), ""]),
    ...facts.map(([, label, value]) => label + ": " + value),
    "",
    "Cum funcționează:",
    ...steps.map((s, i) => i + 1 + ". " + s),
    "",
    ctaLabel + ": " + ctaUrl,
    "",
    "Sărbători cu drag,",
    "Echipa " + BRAND_NAME,
    ...(unsubscribeUrl ? ["", "Dezabonare: " + unsubscribeUrl] : []),
  ].join("\n");

  return { subject, preheader, html, text, ctaUrl };
}

export async function sendSecretSantaInviteEmail({ to, userId = null, vendorName = "", firstName = null, campaignKey, test = false, ...content }) {
  if (!to || !campaignKey) throw new Error("secret_santa_invite_missing_params");
  // fără link de dezabonare funcțional nu trimitem (preferințele de comunicare trebuie respectate)
  const unsubscribeUrl = buildApiUnsubscribeUrl(to);
  if (!unsubscribeUrl) throw new Error("unsubscribe_link_unavailable");
  const { subject, html, text } = buildSecretSantaInviteEmail({ ...content, firstName, vendorName, unsubscribeUrl });
  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: secretSantaInviteTemplate(campaignKey, { test }),
    userId,
    toName: vendorName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: { ...AUTO_HEADERS, "List-Unsubscribe": "<" + unsubscribeUrl + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    },
  });
}

/* ============================================================
   ARTFEST CREATORS - emailul de status al profilului (tranzacțional)
   aprobat / modificări solicitate / respins / suspendat
============================================================ */

const CREATOR_STATUS_EMAIL = {
  approved: {
    subject: "Profilul tău Artfest Creators a fost aprobat",
    heading: "Profilul tău a fost aprobat 🎉",
    intro: "Echipa Artfest a verificat profilul tău Artfest Creators și l-a aprobat.",
    next: "Poți adăuga sau actualiza oricând pachetele de promovare din dashboard.",
    status: "Aprobat",
  },
  changes_requested: {
    subject: "Profilul tău Artfest Creators are nevoie de câteva modificări",
    heading: "Mai sunt câteva modificări de făcut",
    intro: "Echipa Artfest a verificat profilul tău Artfest Creators și îți cere câteva modificări înainte de aprobare.",
    next: "Actualizează profilul și trimite-l din nou spre aprobare.",
    status: "Modificări solicitate",
  },
  rejected: {
    subject: "Profilul tău Artfest Creators nu a fost aprobat",
    heading: "Profilul tău nu a fost aprobat",
    intro: "Echipa Artfest a analizat profilul tău Artfest Creators și nu l-a putut aproba.",
    next: "Dacă ai întrebări, ne poți scrie din secțiunea de asistență.",
    status: "Respins",
  },
  suspended: {
    subject: "Profilul tău Artfest Creators a fost suspendat",
    heading: "Profilul tău a fost suspendat",
    intro: "Profilul tău Artfest Creators nu mai este vizibil momentan.",
    next: "Pentru detalii, contactează echipa Artfest din secțiunea de asistență.",
    status: "Suspendat",
  },
  // moderarea ofertelor (etapa 1c)
  offer_approved: {
    subject: "Oferta ta Artfest Creators a fost aprobată",
    heading: "Oferta ta a fost aprobată",
    intro: "Echipa Artfest a verificat oferta ta de promovare și a aprobat-o.",
    next: "Cât timp oferta este activă, vânzătorii o văd în profilul tău Artfest Creators.",
    status: "Aprobată",
    button: "Vezi ofertele mele",
  },
  offer_changes_requested: {
    subject: "Oferta ta Artfest Creators are nevoie de câteva modificări",
    heading: "Mai sunt câteva modificări la ofertă",
    intro: "Echipa Artfest a verificat oferta ta de promovare și îți cere câteva modificări.",
    next: "Actualizează oferta; versiunea nouă se trimite automat spre verificare. Dacă oferta avea o versiune aprobată, aceasta rămâne vizibilă până atunci.",
    status: "Modificări solicitate",
    button: "Vezi ofertele mele",
  },
  offer_rejected: {
    subject: "Oferta ta Artfest Creators nu a fost aprobată",
    heading: "Oferta ta nu a fost aprobată",
    intro: "Echipa Artfest a analizat oferta ta de promovare și nu a putut-o aproba.",
    next: "Oferta nu apare vânzătorilor. Dacă ai întrebări, ne poți scrie din secțiunea de asistență.",
    status: "Respinsă",
    button: "Vezi ofertele mele",
  },
};

export function buildCreatorProfileStatusEmail({ kind, displayName = "", message = null, offerTitle = null, path = "/influencer/creatori" }) {
  const copy = CREATOR_STATUS_EMAIL[kind];
  if (!copy) throw Object.assign(new Error("unknown_creator_email_kind"), { code: "unknown_creator_email_kind" });
  const e = escapeEmailHtml;
  // linkul duce în contul influencerului (autentificat); nu conține date private
  const link = APP_URL ? `${APP_URL}${path}` : null;
  const greeting = displayName ? `Bună, ${displayName}!` : "Bună!";

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#fdf6f0;border-radius:12px;">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;border:0;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #f1d9c7;border-radius:14px;padding:22px;">
    <p style="margin:0 0 6px;color:#9f1239;font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;">Artfest Creators</p>
    <h2 style="color:#111827;margin:0 0 12px;font-size:22px;">${e(copy.heading)}</h2>
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">${e(greeting)}</p>
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">${e(copy.intro)}</p>
    <table style="width:100%;border-collapse:collapse;margin:0 0 16px;font-size:15px;">
      ${offerTitle ? `<tr><td style="padding:6px 0;color:#6b7280;width:40%;">Oferta</td><td style="padding:6px 0;color:#111827;font-weight:600;">${e(offerTitle)}</td></tr>` : ""}
      <tr><td style="padding:6px 0;color:#6b7280;width:40%;">Status</td><td style="padding:6px 0;color:#111827;font-weight:600;">${e(copy.status)}</td></tr>
    </table>
    ${
      message
        ? `<div style="background:#fdf2f8;border-radius:12px;padding:14px 16px;margin:0 0 16px;"><p style="margin:0 0 6px;color:#374151;font-weight:600;">Mesajul echipei Artfest</p><p style="margin:0;color:#4b5563;line-height:1.6;white-space:pre-wrap;">${e(message)}</p></div>`
        : ""
    }
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">${e(copy.next)}</p>
    ${
      link
        ? `<p style="text-align:center;margin:24px 0 8px;"><a href="${e(link)}" style="display:inline-block;background:#9f1239;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;">${e(copy.button || "Vezi profilul meu")}</a></p>`
        : ""
    }
    <p style="color:#6b7280;margin:16px 0 0;font-size:12px;line-height:1.5;">Primești acest email pentru că ai un cont de influencer Artfest. Este un mesaj despre contul tău, nu un mesaj de marketing.</p>
  </div>
</div>`.trim();

  const text = [
    "Artfest Creators",
    copy.heading,
    "",
    greeting,
    copy.intro,
    ...(offerTitle ? [`Oferta: ${offerTitle}`] : []),
    `Status: ${copy.status}`,
    message ? `\nMesajul echipei Artfest:\n${message}\n` : "",
    copy.next,
    link ? `${copy.button || "Vezi profilul meu"}: ${link}` : "",
  ]
    .filter((line, index, all) => line || all[index - 1])
    .join("\n");

  return { subject: copy.subject, html, text };
}

export async function sendCreatorProfileStatusEmail({ to, toName = null, userId = null, idempotencyKey = null, ...content }) {
  if (!to) throw Object.assign(new Error("missing_recipient"), { code: "missing_recipient" });
  const { subject, html, text } = buildCreatorProfileStatusEmail(content);
  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: `creator_profile_${content.kind}`,
    userId,
    toName,
    idempotencyKey,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* =========================================================
   Artfest Creators 2a - colaborări în schimbul produselor
   (services/creators/creatorCollaborationService.js). Un email per
   eveniment și destinatar (cheie de idempotență = eveniment + utilizator).
   Conține doar numele publice (magazin / creator) și mesajul scris în
   colaborare; fără adrese, telefoane sau emailuri ale celeilalte părți.
========================================================= */

const COLLAB_EMAIL = {
  CREATED: {
    subject: (c) => `Cerere nouă de colaborare de la ${c.storeName}`,
    heading: "Ai primit o cerere de colaborare",
    intro: (c) => `${c.storeName} îți propune o colaborare în schimbul produselor, prin Artfest Creators.`,
    next: "Vezi produsele propuse și răspunde din contul tău: accepți, refuzi sau ceri clarificări înainte să decizi.",
    button: "Vezi cererea",
  },
  ACCEPTED: {
    subject: (c) => `${c.creatorName} a acceptat colaborarea`,
    heading: "Colaborarea a fost acceptată",
    intro: (c) => `${c.creatorName} a acceptat colaborarea propusă de magazinul tău.`,
    next: "Coordonează trimiterea produselor din pagina colaborării, apoi marchează-le ca trimise. Transportul este suportat de tine; Artfest nu percepe comision.",
    button: "Vezi colaborarea",
  },
  REJECTED: {
    subject: (c) => `${c.creatorName} a refuzat cererea de colaborare`,
    heading: "Cererea de colaborare a fost refuzată",
    intro: (c) => `${c.creatorName} nu poate accepta acum colaborarea propusă.`,
    messageLabel: "Motivul",
    next: "Poți căuta alți creatori în catalogul Artfest Creators.",
    button: "Vezi cererea",
  },
  CLARIFICATION: {
    subject: (c) => `Mesaj nou de la ${c.fromLabel} despre colaborare`,
    heading: "Ai un mesaj nou într-o colaborare",
    intro: (c) => `${c.fromLabel} ți-a scris în colaborarea ${c.pairLabel}.`,
    messageLabel: "Mesajul",
    next: "Răspunde din pagina colaborării. Nu trimite adrese, telefoane sau alte date personale în mesaje.",
    button: "Răspunde",
  },
  CONTENT_SUBMITTED: {
    subject: (c) => `${c.creatorName} a trimis dovada promovării`,
    heading: "Promovarea a fost publicată",
    intro: (c) => `${c.creatorName} a trimis linkul către promovarea publicată.`,
    messageLabel: "Nota influencerului",
    next: "Verifică promovarea și confirmă finalizarea sau cere completări. Linkul nu este verificat automat de Artfest.",
    button: "Verifică promovarea",
  },
  COMPLETED: {
    subject: (c) => `Colaborarea cu ${c.storeName} a fost finalizată`,
    heading: "Colaborare finalizată",
    intro: (c) => `${c.storeName} a confirmat finalizarea colaborării. Mulțumim!`,
    next: "Istoricul colaborării rămâne disponibil în contul tău.",
    button: "Vezi colaborarea",
  },
  CANCELED: {
    subject: () => "O colaborare Artfest Creators a fost anulată",
    heading: "Colaborarea a fost anulată",
    intro: (c) => `${c.fromLabel} a anulat colaborarea ${c.pairLabel}.`,
    messageLabel: "Motivul",
    next: "Colaborarea nu mai are pași de urmat. Dacă ai o problemă, o poți raporta echipei Artfest din pagina colaborării.",
    button: "Vezi colaborarea",
  },
};

export const CREATOR_COLLAB_EMAIL_TYPES = Object.freeze(Object.keys(COLLAB_EMAIL));

export function buildCreatorCollaborationEmail({ type, recipientName = "", storeName = "", creatorName = "", fromLabel = "", statusLabel = "", message = null, path = "/" }) {
  const copy = COLLAB_EMAIL[type];
  if (!copy) throw Object.assign(new Error("unknown_creator_collab_email"), { code: "unknown_creator_collab_email" });
  const e = escapeEmailHtml;
  const ctx = {
    storeName: storeName || "Un magazin Artfest",
    creatorName: creatorName || "Creatorul",
    fromLabel: fromLabel || "Echipa Artfest",
    pairLabel: `${storeName || "magazin"} – ${creatorName || "creator"}`,
  };
  const link = APP_URL ? `${APP_URL}${path}` : null;
  const greeting = recipientName ? `Bună, ${recipientName}!` : "Bună!";
  const subject = copy.subject(ctx);
  const intro = copy.intro(ctx);
  // mesajul e deja vizibil destinatarului în aplicație; în email doar un extras
  const excerpt = message ? String(message).slice(0, 600) + (String(message).length > 600 ? "…" : "") : null;

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#fdf6f0;border-radius:12px;">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;border:0;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #f1d9c7;border-radius:14px;padding:22px;">
    <p style="margin:0 0 6px;color:#9f1239;font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;">Artfest Creators · Colaborare</p>
    <h2 style="color:#111827;margin:0 0 12px;font-size:22px;">${e(copy.heading)}</h2>
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">${e(greeting)}</p>
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">${e(intro)}</p>
    <table style="width:100%;border-collapse:collapse;margin:0 0 16px;font-size:15px;">
      <tr><td style="padding:6px 0;color:#6b7280;width:40%;">Magazin</td><td style="padding:6px 0;color:#111827;font-weight:600;">${e(ctx.storeName)}</td></tr>
      <tr><td style="padding:6px 0;color:#6b7280;width:40%;">Creator</td><td style="padding:6px 0;color:#111827;font-weight:600;">${e(ctx.creatorName)}</td></tr>
      ${statusLabel ? `<tr><td style="padding:6px 0;color:#6b7280;width:40%;">Status</td><td style="padding:6px 0;color:#111827;font-weight:600;">${e(statusLabel)}</td></tr>` : ""}
      <tr><td style="padding:6px 0;color:#6b7280;width:40%;">Tip</td><td style="padding:6px 0;color:#111827;">În schimbul produselor, fără plată și fără comision Artfest</td></tr>
    </table>
    ${
      excerpt
        ? `<div style="background:#fdf2f8;border-radius:12px;padding:14px 16px;margin:0 0 16px;"><p style="margin:0 0 6px;color:#374151;font-weight:600;">${e(copy.messageLabel || "Mesajul")}</p><p style="margin:0;color:#4b5563;line-height:1.6;white-space:pre-wrap;">${e(excerpt)}</p></div>`
        : ""
    }
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">${e(copy.next)}</p>
    ${
      link
        ? `<p style="text-align:center;margin:24px 0 8px;"><a href="${e(link)}" style="display:inline-block;background:#9f1239;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;">${e(copy.button)}</a></p>`
        : ""
    }
    <p style="color:#6b7280;margin:16px 0 0;font-size:12px;line-height:1.5;">Primești acest email pentru că participi la o colaborare Artfest Creators. Este un mesaj despre contul tău, nu un mesaj de marketing.</p>
  </div>
</div>`.trim();

  const text = [
    "Artfest Creators · Colaborare",
    copy.heading,
    "",
    greeting,
    intro,
    `Magazin: ${ctx.storeName}`,
    `Creator: ${ctx.creatorName}`,
    statusLabel ? `Status: ${statusLabel}` : "",
    "Tip: în schimbul produselor, fără plată și fără comision Artfest",
    excerpt ? `\n${copy.messageLabel || "Mesajul"}:\n${excerpt}\n` : "",
    copy.next,
    link ? `${copy.button}: ${link}` : "",
  ]
    .filter((line, index, all) => line || all[index - 1])
    .join("\n");

  return { subject, html, text };
}

export async function sendCreatorCollaborationEmail({ to, toName = null, userId = null, idempotencyKey = null, ...content }) {
  if (!to) throw Object.assign(new Error("missing_recipient"), { code: "missing_recipient" });
  const { subject, html, text } = buildCreatorCollaborationEmail(content);
  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: `creator_collab_${String(content.type).toLowerCase()}`,
    userId,
    toName,
    idempotencyKey,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/* =========================================================
   Cereri de ofertă trimise de vizitatori fără cont
   (services/customerRequestGuestService.js). Linkurile conțin un token
   în fragmentul URL (#t=...), nu în query: nu ajunge în jurnalele
   serverului și nici în Referer. Nu conțin date despre vânzători în afara
   numelui public al magazinului.
========================================================= */

function buildGuestRequestEmailHtml({ heading, paragraphs = [], buttonText, buttonUrl, footer }) {
  const body = paragraphs
    .filter(Boolean)
    .map((p) => `<p style="color:#374151;margin:0 0 14px;line-height:1.6;">${p}</p>`)
    .join("\n    ");

  return `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#f9fafb;border-radius:12px;">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;border:0;outline:none;text-decoration:none;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;padding:22px;">
    <h2 style="color:#111827;margin:0 0 12px;font-size:22px;">${heading}</h2>
    ${body}
    ${
      buttonUrl
        ? `<p style="text-align:center;margin:24px 0 8px;">
      <a href="${buttonUrl}" style="display:inline-block;background:#111827;color:#ffffff;padding:14px 22px;border-radius:8px;text-decoration:none;font-weight:600;">${buttonText}</a>
    </p>`
        : ""
    }
  </div>
  <p style="font-size:12px;color:#9ca3af;text-align:center;margin:20px 0 0;line-height:1.5;">
    ${footer}
  </p>
</div>`.trim();
}

function sendGuestRequestMail({ to, toName, subject, template, html, text }) {
  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template,
    toName: toName || null,
    mailOptions: {
      ...senderEnvelope("noreply"),
      to,
      subject,
      html,
      text,
      headers: AUTO_HEADERS,
    },
  });
}

/*
 * Confirmarea unei cereri trimise fără cont. Două variante, alese pe
 * server; pagina vizitatorului arată ACELAȘI mesaj în ambele cazuri:
 *  - email fără cont: „Confirmă și publică”;
 *  - email care are deja cont Artfest: „Autentifică-te pentru a publica”
 *    (cererea se publică în cont doar după autentificare).
 */
export async function sendGuestCustomerRequestConfirmEmail({
  to,
  displayName,
  requestTitle,
  confirmUrl,
  accountExists = false,
  expiresHours = 48,
}) {
  if (!to || !confirmUrl) return;

  const name = escapeEmailHtml(displayName || "");
  const title = escapeEmailHtml(requestTitle || "cererea ta");
  const safeUrl = escapeEmailHtml(confirmUrl);

  const subject = accountExists
    ? `Autentifică-te pentru a publica cererea pe ${BRAND_NAME}`
    : `Confirmă cererea ta pe ${BRAND_NAME}`;

  const heading = accountExists ? "Ai deja un cont Artfest" : "Confirmă-ți cererea";

  const paragraphs = accountExists
    ? [
        `Bună${name ? `, ${name}` : ""}! Am primit cererea „${title}”, trimisă cu această adresă de email.`,
        `Adresa are deja un cont ${BRAND_NAME}. Ca să publicăm cererea în contul tău, deschide linkul de mai jos și autentifică-te. Cererea completată te așteaptă.`,
        `Linkul este valabil ${expiresHours} de ore.`,
      ]
    : [
        `Bună${name ? `, ${name}` : ""}! Am primit cererea „${title}”.`,
        `Confirmă adresa de email ca să publicăm cererea. Abia după confirmare o vor vedea artizanii potriviți și îți vor putea trimite oferte.`,
        `Linkul este valabil ${expiresHours} de ore. Nu ai nevoie de cont sau de parolă.`,
      ];

  const html = buildGuestRequestEmailHtml({
    heading,
    paragraphs,
    buttonText: accountExists ? "Autentifică-te și publică cererea" : "Confirmă și publică cererea",
    buttonUrl: safeUrl,
    footer: `Dacă nu tu ai trimis această cerere, ignoră emailul: fără confirmare, cererea nu se publică și se șterge automat. Email generat automat de ${BRAND_NAME}.`,
  });

  const text = [
    heading,
    "",
    `Am primit cererea „${requestTitle || "cererea ta"}”.`,
    accountExists
      ? "Adresa are deja un cont Artfest. Autentifică-te din linkul de mai jos ca să publicăm cererea în contul tău."
      : "Confirmă adresa de email ca să publicăm cererea. Nu ai nevoie de cont sau de parolă.",
    "",
    confirmUrl,
    "",
    `Linkul este valabil ${expiresHours} de ore.`,
    "Dacă nu tu ai trimis cererea, ignoră acest email.",
  ].join("\n");

  return sendGuestRequestMail({
    to,
    toName: displayName,
    subject,
    template: accountExists ? "guest_customer_request_confirm_account" : "guest_customer_request_confirm",
    html,
    text,
  });
}

/* Link nou de acces la cererile vizitatorului („Trimite-mi linkul din nou”). */
export async function sendGuestCustomerRequestAccessEmail({ to, displayName, accessUrl, expiresDays = 14 }) {
  if (!to || !accessUrl) return;

  const name = escapeEmailHtml(displayName || "");
  const subject = `Linkul către cererile tale pe ${BRAND_NAME}`;

  const html = buildGuestRequestEmailHtml({
    heading: "Cererile tale de ofertă",
    paragraphs: [
      `Bună${name ? `, ${name}` : ""}! Ai cerut un link nou către cererile tale.`,
      `Din link vezi ofertele primite și poți adăuga fotografii. Linkul este valabil ${expiresDays} zile; nu îl trimite altor persoane.`,
    ],
    buttonText: "Vezi cererile și ofertele",
    buttonUrl: escapeEmailHtml(accessUrl),
    footer: `Dacă nu tu ai cerut linkul, ignoră emailul. Email generat automat de ${BRAND_NAME}.`,
  });

  const text = [
    "Cererile tale de ofertă",
    "",
    "Ai cerut un link nou către cererile tale. Nu îl trimite altor persoane.",
    "",
    accessUrl,
    "",
    `Linkul este valabil ${expiresDays} zile.`,
  ].join("\n");

  return sendGuestRequestMail({ to, toName: displayName, subject, template: "guest_customer_request_access", html, text });
}

/*
 * Ofertă nouă la cererea unui vizitator. Doar numele public al magazinului
 * și titlul cererii (deja public); prețul și detaliile se văd pe pagină.
 */
export async function sendGuestCustomerRequestOfferEmail({
  to,
  displayName,
  requestTitle,
  vendorName,
  accessUrl,
  expiresDays = 14,
}) {
  if (!to || !accessUrl) return;

  const name = escapeEmailHtml(displayName || "");
  const subject = `Ai primit o ofertă nouă pe ${BRAND_NAME}`;

  const html = buildGuestRequestEmailHtml({
    heading: "Ai primit o ofertă nouă",
    paragraphs: [
      `Bună${name ? `, ${name}` : ""}! ${escapeEmailHtml(vendorName || "Un artizan Artfest")} a răspuns la cererea „${escapeEmailHtml(requestTitle || "cererea ta")}”.`,
      "Deschide linkul ca să vezi oferta. Pentru a discuta cu artizanul sau a continua spre comandă, îți poți crea un cont gratuit cu același email.",
      "Ca să nu primești prea multe emailuri, următoarea notificare pleacă după ce deschizi cererea.",
    ],
    buttonText: "Vezi oferta",
    buttonUrl: escapeEmailHtml(accessUrl),
    footer: `Linkul este personal și valabil ${expiresDays} zile. Email generat automat de ${BRAND_NAME}.`,
  });

  const text = [
    "Ai primit o ofertă nouă",
    "",
    `${vendorName || "Un artizan Artfest"} a răspuns la cererea „${requestTitle || "cererea ta"}”.`,
    "",
    accessUrl,
    "",
    "Linkul este personal; nu îl trimite altor persoane.",
  ].join("\n");

  return sendGuestRequestMail({ to, toName: displayName, subject, template: "guest_customer_request_offer", html, text });
}

/* =========================================================
   Abonamente Pro/Business: bun venit, domeniu, discuții telefonice
   (services/planServices/planServiceNotifications.js). Fără date interne:
   doar ce vede și furnizorul în dashboard. Trimiterea e deduplicată de apelant
   (PlanServiceDispatch) + idempotencyKey la Resend.
========================================================= */

export const PLAN_SERVICE_CONTACT_TEXT =
  "După activarea abonamentului, echipa Artfest te va contacta pentru alegerea și configurarea domeniului propriu, de luni până vineri, între orele 08:00 și 16:00. Dacă preferi, îți poți programa o discuție la o oră convenabilă pentru tine.";

const PLAN_SERVICE_TZ = "Europe/Bucharest";

export function formatMeetingWhenRo(value) {
  if (!value) return "";
  const d = new Date(value);
  const day = d.toLocaleDateString("ro-RO", { timeZone: PLAN_SERVICE_TZ, weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const time = d.toLocaleTimeString("ro-RO", { timeZone: PLAN_SERVICE_TZ, hour: "2-digit", minute: "2-digit" });
  return `${day}, ora ${time}`;
}

const PLAN_SERVICE_COPY = {
  subscription_welcome: (c) => ({
    subject: `Bun venit în Artfest ${c.planName}!`,
    heading: `Abonamentul ${c.planName} este activ`,
    paragraphs: [
      `Plata a fost confirmată, iar abonamentul ${c.planName}${c.periodLabel ? ` (${c.periodLabel})` : ""} este activ.`,
      c.domainNote || PLAN_SERVICE_CONTACT_TEXT,
      "Din dashboard poți vedea starea configurării domeniului și, dacă dorești, îți poți programa o discuție telefonică.",
    ],
    rows: [
      ["Plan", c.planName],
      c.priceLabel ? ["Tarif", c.priceLabel] : null,
      c.paidThrough ? ["Perioadă achitată până la", c.paidThrough] : null,
    ],
    button: "Deschide dashboardul",
  }),
  meeting_confirmed: (c) => ({
    subject: "Discuția cu echipa Artfest este programată",
    heading: "Discuția ta este programată",
    paragraphs: [
      `Te sunăm ${c.when}, la numărul ${c.phone}.`,
      "Discuția este telefonică. Programarea nu reprezintă rezervarea domeniului: disponibilitatea lui se verifică în timpul configurării.",
      "Dacă nu mai poți, anulează sau reprogramează discuția din dashboard.",
    ],
    rows: [
      ["Data și ora", c.when],
      ["Durata", `${c.durationMinutes} de minute`],
      ["Telefon", c.phone],
      c.preferredDomain ? ["Domeniul preferat", c.preferredDomain] : null,
    ],
    button: "Gestionează programarea",
  }),
  meeting_rescheduled: (c) => ({
    subject: "Discuția cu echipa Artfest a fost reprogramată",
    heading: "Discuția a fost reprogramată",
    paragraphs: [
      `Noua programare: ${c.when}. Te sunăm la numărul ${c.phone}.`,
      c.previousWhen ? `Programarea anterioară (${c.previousWhen}) a fost anulată.` : "",
      "Programarea nu reprezintă rezervarea domeniului.",
    ],
    rows: [
      ["Data și ora", c.when],
      ["Durata", `${c.durationMinutes} de minute`],
      ["Telefon", c.phone],
    ],
    button: "Gestionează programarea",
  }),
  meeting_cancelled: (c) => ({
    subject: "Discuția cu echipa Artfest a fost anulată",
    heading: "Discuția a fost anulată",
    paragraphs: [
      `Discuția din ${c.when} a fost anulată.`,
      c.domainOpen
        ? "Echipa Artfest te va contacta pentru configurarea domeniului, de luni până vineri, între orele 08:00 și 16:00. Poți programa oricând o nouă discuție din dashboard."
        : "",
    ],
    rows: [["Programarea anulată", c.when]],
    button: "Deschide dashboardul",
  }),
  meeting_reminder: (c) => ({
    subject: "Reamintire: discuția cu echipa Artfest",
    heading: "Reamintire: discuția ta cu echipa Artfest",
    paragraphs: [
      `Te sunăm ${c.when}, la numărul ${c.phone}.`,
      "Dacă nu mai poți, anulează sau reprogramează discuția din dashboard.",
    ],
    rows: [
      ["Data și ora", c.when],
      ["Telefon", c.phone],
    ],
    button: "Gestionează programarea",
  }),
  admin_domain_request: (c) => ({
    subject: `Solicitare nouă de domeniu: ${c.vendorName}`,
    heading: "Solicitare nouă de domeniu",
    paragraphs: [
      `${c.vendorName} are abonament ${c.planName} cu plata confirmată. Solicitarea de domeniu a fost creată automat.`,
      "Detaliile și datele de contact sunt în Admin › Întâlniri și programări.",
    ],
    rows: [
      ["Furnizor", c.vendorName],
      ["Plan", c.planName],
      ["Magazin", c.storeName || "neasociat încă"],
    ],
    button: "Deschide în Admin",
  }),
};

export function buildPlanServiceEmail(kind, context = {}) {
  const copyOf = PLAN_SERVICE_COPY[kind];
  if (!copyOf) throw Object.assign(new Error("unknown_plan_service_email"), { code: "unknown_plan_service_email" });
  const copy = copyOf(context);
  const e = escapeEmailHtml;
  const link = APP_URL ? `${APP_URL}${context.path || "/desktop"}` : null;
  const greeting = context.recipientName ? `Bună, ${context.recipientName}!` : "Bună!";
  const paragraphs = copy.paragraphs.filter(Boolean);
  const rows = copy.rows.filter(Boolean);

  const html = `
<div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial,sans-serif;max-width:640px;margin:auto;padding:20px;background:#fdf6f0;border-radius:12px;">
  <div style="text-align:center;margin-bottom:20px;">
    <img src="${EMAIL_LOGO_URL}" alt="${BRAND_NAME} logo" width="120" style="display:block;margin:0 auto;border:0;max-width:120px;height:auto;">
  </div>
  <div style="background:#ffffff;border:1px solid #f1d9c7;border-radius:14px;padding:22px;">
    <h2 style="color:#111827;margin:0 0 12px;font-size:22px;">${e(copy.heading)}</h2>
    <p style="color:#374151;margin:0 0 12px;line-height:1.6;">${e(greeting)}</p>
    ${paragraphs.map((p) => `<p style="color:#374151;margin:0 0 12px;line-height:1.6;">${e(p)}</p>`).join("\n    ")}
    ${
      rows.length
        ? `<table style="width:100%;border-collapse:collapse;margin:4px 0 16px;font-size:15px;">${rows
            .map(([k, v]) => `<tr><td style="padding:6px 0;color:#6b7280;width:42%;">${e(k)}</td><td style="padding:6px 0;color:#111827;font-weight:600;">${e(v)}</td></tr>`)
            .join("")}</table>`
        : ""
    }
    ${
      link
        ? `<p style="text-align:center;margin:24px 0 8px;"><a href="${e(link)}" style="display:inline-block;background:#9f1239;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;">${e(copy.button)}</a></p>`
        : ""
    }
    <p style="color:#6b7280;margin:16px 0 0;font-size:12px;line-height:1.5;">Este un mesaj despre contul tău ${e(BRAND_NAME)}, nu un mesaj de marketing.</p>
  </div>
</div>`.trim();

  const text = [
    copy.heading,
    "",
    greeting,
    ...paragraphs,
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    link ? `\n${copy.button}: ${link}` : "",
  ].join("\n");

  return { subject: copy.subject, html, text };
}

export async function sendPlanServiceEmail({ to, toName = null, userId = null, idempotencyKey = null, kind, ...context }) {
  if (!to) throw Object.assign(new Error("missing_recipient"), { code: "missing_recipient" });
  const { subject, html, text } = buildPlanServiceEmail(kind, context);
  return sendMailLogged({
    senderKey: "noreply",
    to,
    subject,
    template: `plan_service_${kind}`,
    userId,
    toName,
    idempotencyKey,
    mailOptions: { ...senderEnvelope("noreply"), to, subject, html, text, headers: AUTO_HEADERS },
  });
}

/**
 * ✉️ Emailurile contului unui client de magazin independent (verificare email, resetare parolă, link de acces la
 * documente): identitatea magazinului (nume în antet și la expeditor, fără logo / linkuri Artfest), aceeași adresă
 * tehnică autorizată. Linkul e singurul element de acțiune. Fără reîncercări automate pe același token (id fix).
 */
export async function sendStoreCustomerAccountEmail({ to, storeName, kind, link, customerName = "", logId }) {
  const store = String(storeName || "").trim();
  if (!to || !store || !link || !logId) return null;
  const COPY = {
    verify: {
      subject: `Confirmă adresa de email - ${store}`,
      title: "Confirmă adresa de email",
      lines: [`Mulțumim că ți-ai creat un cont la ${store}.`, "Apasă pe butonul de mai jos pentru a confirma adresa de email. Linkul este valabil 24 de ore."],
      cta: "Confirmă adresa",
    },
    reset: {
      subject: `Resetarea parolei - ${store}`,
      title: "Resetarea parolei",
      lines: [`Am primit o cerere de resetare a parolei pentru contul tău de la ${store}.`, "Linkul este valabil 60 de minute. Dacă nu ai cerut tu resetarea, ignoră acest mesaj."],
      cta: "Alege o parolă nouă",
    },
    documents: {
      subject: `Comenzile și documentele tale - ${store}`,
      title: "Accesează comenzile și documentele",
      lines: [`Ai cerut acces la comenzile și facturile tale de la ${store}.`, "Linkul este valabil 60 de minute și poate fi folosit doar de tine. Dacă nu ai cerut accesul, ignoră acest mesaj."],
      cta: "Vezi comenzile și documentele",
    },
  };
  const copy = COPY[kind];
  if (!copy) return null;
  const name = String(customerName || "").trim();
  const log = { userId: null, toEmail: to, toName: name || null, senderKey: "noreply", template: `store_customer_${kind}`, subject: copy.subject };
  if (!(await claimEmailOnce({ id: logId, ...log }))) return null;
  const greeting = name ? `Bună, ${name},` : "Bună,";
  return sendMailLogged({
    ...log,
    to,
    logId,
    idempotencyKey: logId,
    mailOptions: {
      ...senderEnvelope("noreply"),
      ...ownStoreFrom(store),
      to,
      subject: copy.subject,
      html: ownStoreEmailHtml({
        store,
        title: escapeEmailHtml(copy.title),
        bodyHtml: [greeting, ...copy.lines]
          .map((line) => `<p style="color:#374151;margin:0 0 12px;line-height:1.6;">${escapeEmailHtml(line)}</p>`)
          .concat(`<p style="margin:18px 0;"><a href="${escapeEmailHtml(link)}" style="display:inline-block;background:#111827;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;">${escapeEmailHtml(copy.cta)}</a></p>`)
          .join("\n"),
      }),
      text: [greeting, "", ...copy.lines, "", link, "", ownStoreFooter(store)].join("\n"),
      headers: AUTO_HEADERS,
    },
  });
}
