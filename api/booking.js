"use strict";

/**
 * POST /api/booking
 * Vercel Node serverless function (CommonJS).
 *
 * Order of checks: method → JSON body size → honeypot → minimum 3 s since the form opened
 * → Cloudflare Turnstile → in-memory rate limit (5/hour/IP, best effort) → validation
 * → server-side price recalculation → booking reference → admin email → customer email.
 *
 * Env: GMAIL_USER, GMAIL_APP_PASSWORD, ADMIN_EMAIL, TURNSTILE_SECRET_KEY, SITE_URL
 * Local testing falls back to Cloudflare's always-passing test secret.
 */

const crypto = require("node:crypto");
const nodemailer = require("nodemailer");
const PACKAGES = require("../data/packages.json");

const MAX_BODY_BYTES = 16 * 1024;
const MIN_FORM_AGE_MS = 3000;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

const TEST_TURNSTILE_SECRET = "1x0000000000000000000000000000000AA";
const PACKAGE_MAP = new Map(PACKAGES.map((p) => [p.slug, p]));

const SITE = {
  name: "Incredible Pak Travel & Tours Pvt Ltd",
  shortName: "Incredible Pak Tours",
  phone: "0302-6675264",
  phoneIntl: "+923026675264",
  whatsapp: "923026675264",
  email: "incrediblepaktours@gmail.com",
  licence: "0260199"
};

const CITIES = ["Lahore", "Gujranwala", "Wazirabad", "Gujrat", "Islamabad", "Faisalabad", "Other"];
const ROOMS = ["shared", "couple"];
const TIMES = ["This weekend", "Next 2 weeks", "Next month", "Other date (write in message)"];

/* --------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */
const esc = (v) =>
  String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const money = (n) => "Rs " + Math.round(Number(n) || 0).toLocaleString("en-US");
const clean = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length) return forwarded.split(",")[0].trim();
  if (Array.isArray(forwarded) && forwarded.length) return String(forwarded[0]).trim();
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

/* Best-effort in-memory limiter. Serverless instances are short lived, so this stops
   bursts, not determined abuse. Cloudflare Turnstile is the main gate. */
const rateBuckets = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const hits = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (hits.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(ip, hits);
    return true;
  }
  hits.push(now);
  rateBuckets.set(ip, hits);
  if (rateBuckets.size > 5000) {
    for (const [key, list] of rateBuckets) {
      if (!list.some((t) => now - t < RATE_LIMIT_WINDOW_MS)) rateBuckets.delete(key);
    }
  }
  return false;
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    const isObject = typeof req.body === "object";
    const raw = isObject ? JSON.stringify(req.body) : String(req.body);
    const size = Buffer.byteLength(raw);
    if (size > MAX_BODY_BYTES) return { tooLarge: true };
    if (isObject) return { body: req.body, size };
    try {
      return { body: JSON.parse(raw || "{}"), size };
    } catch {
      return { invalid: true };
    }
  }

  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        resolve({ tooLarge: true });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve({ body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"), size });
      } catch {
        resolve({ invalid: true });
      }
    });
    req.on("error", () => {
      if (!done) {
        done = true;
        resolve({ invalid: true });
      }
    });
  });
}

async function verifyTurnstile(token, ip) {
  if (!token || typeof token !== "string") return false;
  const secret = process.env.TURNSTILE_SECRET_KEY || TEST_TURNSTILE_SECRET;
  const form = new URLSearchParams({ secret, response: token.slice(0, 2048) });
  if (ip && ip !== "unknown") form.set("remoteip", ip);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
      signal: controller.signal
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data && data.success === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/* --------------------------------------------------------------------------
   Pricing — always recalculated here, never trusted from the browser
   -------------------------------------------------------------------------- */
function priceQuote(pkg, { adults, kids48, kidsU4, room }) {
  const coupleRoom = room === "couple";
  const base = coupleRoom ? Math.floor(adults / 2) * pkg.couple : adults * pkg.solo;
  const kidsCost = kids48 * Math.round(pkg.solo / 2);
  const paying = adults + kids48;
  return {
    base,
    kidsCost,
    total: base + kidsCost,
    advance: pkg.advance ? pkg.advance * paying : 0,
    paying,
    persons: paying + kidsU4,
    coupleRoom
  };
}

/* --------------------------------------------------------------------------
   Validation
   -------------------------------------------------------------------------- */
function validate(body) {
  const errors = [];
  const data = {
    packageSlug: clean(body.package, 80),
    name: clean(body.name, 80),
    phone: clean(body.phone, 25),
    email: clean(body.email, 120).toLowerCase(),
    city: clean(body.city, 40),
    when: clean(body.when, 60),
    dateNote: clean(body.dateNote, 60) || clean(body.date, 60),
    room: clean(body.room, 20),
    adults: Number.parseInt(body.adults, 10),
    kids48: Number.parseInt(body.kids48, 10) || 0,
    kidsU4: Number.parseInt(body.kidsU4, 10) || 0,
    message: clean(body.message, 1500),
    inquiry: body.inquiry === "Information" ? "Information" : "Booking",
    consent: body.consent === true || body.consent === "true" || body.consent === "on"
  };

  const pkg = PACKAGE_MAP.get(data.packageSlug);
  if (!pkg) errors.push("Please choose a valid tour package.");

  if (!data.name || data.name.replace(/\s/g, "").length < 3) errors.push("Please write your full name.");
  if (!/^(03\d{9}|\+923\d{9}|923\d{9}|00923\d{9})$/.test(data.phone.replace(/[\s\-()]/g, ""))) {
    errors.push("Please write a valid Pakistani mobile number (03XXXXXXXXX or +923XXXXXXXXX).");
  }
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(data.email)) errors.push("Please write a valid email address.");
  if (!CITIES.includes(data.city)) errors.push("Please choose your departure city.");
  if (!data.when || data.when.length > 60) errors.push("Please choose when you want to travel.");
  if (!ROOMS.includes(data.room)) errors.push("Please choose a room type.");
  if (!Number.isInteger(data.adults) || data.adults < 1 || data.adults > 20) errors.push("Adults must be between 1 and 20.");
  if (!Number.isInteger(data.kids48) || data.kids48 < 0 || data.kids48 > 10) errors.push("Kids 4-8 must be between 0 and 10.");
  if (!Number.isInteger(data.kidsU4) || data.kidsU4 < 0 || data.kidsU4 > 10) errors.push("Kids under 4 must be between 0 and 10.");
  if (data.room === "couple" && data.adults >= 2 && data.adults % 2 !== 0) {
    errors.push("A couple room needs an even number of adults (2, 4...). Please choose a shared room or add one more adult.");
  }
  if (!data.consent) errors.push("Please accept the terms to continue.");

  return { data, pkg, errors, valid: errors.length === 0 };
}

function makeReference(now) {
  const yy = String(now.getFullYear()).slice(2);
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase().slice(0, 4);
  return `IPT-${yy}${mm}${dd}-${suffix}`;
}

/* --------------------------------------------------------------------------
   Emails
   -------------------------------------------------------------------------- */
function getTransporter() {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) return null;
  return nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass }
  });
}

const wrapEmail = (heading, inner) => `
<div style="margin:0;padding:0;background:#F6F9FD;font-family:Poppins,Arial,Helvetica,sans-serif;color:#231F20">
  <div style="max-width:600px;margin:0 auto;padding:16px">
    <div style="background:linear-gradient(135deg,#2F4FA2,#1C9AE0);border-radius:16px 16px 0 0;padding:22px 24px;color:#fff">
      <div style="font-size:12px;letter-spacing:.12em;text-transform:uppercase;opacity:.85">${esc(SITE.shortName)}</div>
      <div style="font-size:20px;font-weight:700;margin-top:6px">${esc(heading)}</div>
    </div>
    <div style="background:#fff;border-radius:0 0 16px 16px;padding:22px 24px;font-size:14px;line-height:1.65">${inner}</div>
    <div style="text-align:center;font-size:11.5px;color:#7b8798;padding:14px 8px 4px">
      ${esc(SITE.name)} &middot; SECP Licence No. ${esc(SITE.licence)}<br>
      Allama Iqbal Town, Lahore, Pakistan &middot; ${esc(SITE.phone)}
    </div>
  </div>
</div>`;

const row = (label, value) =>
  `<tr><td style="padding:6px 0;color:#5B6472;width:42%">${esc(label)}</td><td style="padding:6px 0;font-weight:600">${esc(value)}</td></tr>`;

function customerEmail(data, pkg, quote, ref) {
  const subject = `Booking request received — ${ref} — ${pkg.title}`;
  const inner = `
    <p style="margin:0 0 12px">Dear ${esc(data.name)},</p>
    <p style="margin:0 0 14px">Thank you for booking with Incredible Pak Travel &amp; Tours. We have received your request. Our team will contact you on WhatsApp soon to confirm your seats.</p>
    <div style="background:#F2F8FF;border:1px solid #D6E6F8;border-radius:12px;padding:14px;margin:0 0 16px">
      <table style="width:100%;border-collapse:collapse;font-size:13.5px">
        ${row("Booking reference", ref)}
        ${row("Tour", pkg.title)}
        ${row("Departure city", data.city)}
        ${row("Preferred date", data.dateNote ? `${data.when} (${data.dateNote})` : data.when)}
        ${row("Persons", String(quote.persons))}
        ${row("Room", quote.coupleRoom ? "Couple room" : "Shared room, 4 persons")}
        ${row("Estimated cost", money(quote.total))}
        ${row("Advance to confirm", quote.advance ? money(quote.advance) : "Our team will share the amount")}
      </table>
    </div>
    <p style="margin:0 0 10px;font-size:12.5px;color:#5B6472">This is an estimate. The free seat offer, final price and payment details will be confirmed by our team on WhatsApp. Please do not send money to any account you have not confirmed with us first.</p>
    <p style="margin:0 0 8px;font-weight:600">What happens next</p>
    <ol style="margin:0 0 16px;padding-left:20px">
      <li>Our team reviews your request and checks seat availability.</li>
      <li>We message you on WhatsApp to confirm the tour, the offer and the advance amount.</li>
      <li>You pay the advance to confirm your seats. Registration closes 1 week before departure.</li>
      <li>The remaining amount is paid by hand at departure.</li>
    </ol>
    <p style="margin:0 0 16px">Need anything right now? Message us on WhatsApp or call ${esc(SITE.phone)}.</p>
    <p style="margin:0 0 20px">
      <a href="https://wa.me/${esc(SITE.whatsapp)}?text=${encodeURIComponent(`Assalam o Alaikum, my booking reference is ${ref}.`)}"
         style="display:inline-block;background:#0DA85A;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:600">Chat with us on WhatsApp</a>
    </p>
    <p style="margin:0;font-size:12.5px;color:#5B6472">Travel details, packing list and pick-up points are on our website. This email is a summary of your request, not a ticket.</p>`;
  return { subject, html: wrapEmail("Booking request received", inner), text: `Booking reference: ${ref}\nTour: ${pkg.title}\nPersons: ${quote.persons}\nEstimated cost: ${money(quote.total)}\nWe will contact you on WhatsApp soon. Phone: ${SITE.phone}` };
}

function adminEmail(data, pkg, quote, ref, meta) {
  const subject = `${data.inquiry === "Information" ? "Info request" : "New booking"} ${ref} — ${pkg.title}`;
  const inner = `
    <p style="margin:0 0 12px"><strong>${esc(data.inquiry === "Information" ? "Information request" : "New booking request")}</strong> from the website.</p>
    <table style="width:100%;border-collapse:collapse;font-size:13.5px">
      ${row("Reference", ref)}
      ${row("Tour", pkg.title)}
      ${row("Name", data.name)}
      ${row("Phone / WhatsApp", data.phone)}
      ${row("Email", data.email)}
      ${row("Departure city", data.city)}
      ${row("Preferred date", data.dateNote ? `${data.when} (${data.dateNote})` : data.when)}
      ${row("Room", quote.coupleRoom ? "Couple room" : "Shared room, 4 persons")}
      ${row("Adults", String(data.adults))}
      ${row("Kids 4-8", String(data.kids48))}
      ${row("Kids under 4", String(data.kidsU4))}
      ${row("Total persons", String(quote.persons))}
      ${row("Estimated cost", money(quote.total))}
      ${row("Advance", quote.advance ? money(quote.advance) : "Not set for this package")}
      ${row("Message", data.message || "-")}
      ${row("Received", meta.receivedAt)}
      ${row("IP", meta.ip)}
    </table>
    <p style="margin:14px 0 0;font-size:12.5px;color:#5B6472">Reply to this email to answer the customer directly (reply-to is set). Prices were recalculated on the server from data/packages.json.</p>`;
  return { subject, html: wrapEmail("New booking request", inner) };
}

/* --------------------------------------------------------------------------
   Handler
   -------------------------------------------------------------------------- */
module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { ok: false, message: "Method not allowed." });
  }

  const ip = clientIp(req);

  const parsed = await readBody(req);
  if (parsed.tooLarge) return json(res, 413, { ok: false, message: "Your message is too long. Please shorten it and try again." });
  if (parsed.invalid || !parsed.body || typeof parsed.body !== "object") {
    return json(res, 400, { ok: false, message: "We could not read the form. Please refresh the page and try again." });
  }
  const body = parsed.body;

  /* 1. Honeypot — real browsers leave this empty. */
  if (typeof body.website === "string" && body.website.trim() !== "") {
    return json(res, 400, { ok: false, message: "We could not accept this request. Please message us on WhatsApp." });
  }

  /* 2. The form must have been open for at least 3 seconds. */
  const openedAt = Number(body.openedAt);
  const age = Date.now() - openedAt;
  if (!Number.isFinite(openedAt) || age < MIN_FORM_AGE_MS) {
    return json(res, 400, { ok: false, message: "Please take a moment to check the form, then send it again." });
  }
  if (age > 24 * 60 * 60 * 1000) {
    return json(res, 400, { ok: false, message: "This form was open for too long. Please refresh the page and send it again." });
  }

  /* 3. Cloudflare Turnstile. */
  const token = typeof body.token === "string" ? body.token : "";
  const human = await verifyTurnstile(token, ip);
  if (!human) {
    return json(res, 400, { ok: false, message: "The security check did not pass. Please refresh the page and try again, or message us on WhatsApp." });
  }

  /* 4. Best-effort rate limit. */
  if (rateLimited(ip)) {
    return json(res, 429, { ok: false, message: "Too many requests. Please try again later or message us on WhatsApp." });
  }

  /* 5. Validation. */
  const { data, pkg, errors, valid } = validate(body);
  if (!valid) {
    return json(res, 400, { ok: false, message: errors[0] || "Please check the form and try again.", errors });
  }

  /* 6. Prices are recalculated here — the browser is never trusted. */
  const quote = priceQuote(pkg, data);

  const transporter = getTransporter();
  if (!transporter) {
    console.error("booking: GMAIL_USER / GMAIL_APP_PASSWORD are not set");
    return json(res, 503, { ok: false, message: "Booking is not available right now. Please message us on WhatsApp and we will book it for you." });
  }

  const now = new Date();
  const ref = makeReference(now);
  const from = `"${SITE.shortName}" <${process.env.GMAIL_USER}>`;
  const adminTo = process.env.ADMIN_EMAIL || process.env.GMAIL_USER;

  const admin = adminEmail(data, pkg, quote, ref, {
    ip,
    receivedAt: now.toUTCString()
  });
  const customer = customerEmail(data, pkg, quote, ref);

  /* Admin first: if this fails the request really did fail. */
  try {
    await transporter.sendMail({
      from,
      to: adminTo,
      replyTo: `"${data.name}" <${data.email}>`,
      subject: admin.subject,
      html: admin.html
    });
  } catch (err) {
    console.error("booking: admin email failed:", err && err.message);
    return json(res, 502, { ok: false, message: "We could not send your request right now. Please message us on WhatsApp and we will book it for you." });
  }

  /* Customer email is a courtesy: if it bounces, the booking still stands. */
  try {
    await transporter.sendMail({
      from,
      to: data.email,
      replyTo: `${SITE.email}`,
      subject: customer.subject,
      html: customer.html,
      text: customer.text
    });
  } catch (err) {
    console.error("booking: customer email failed:", err && err.message);
  }

  return json(res, 200, { ok: true, ref });
};

/* Exported for local tests only. */
module.exports._internals = { priceQuote, validate, makeReference, esc };
