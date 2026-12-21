// Runs automatically after Netlify accepts a quote-form submission (spam is already filtered out).
// It writes the customer's text message into a small queue. The iPhone shortcut picks it up
// from /api/text-queue and sends it from the business phone.
// It also emails a short "KKLEAD" ping to the business phone's carrier text gateway
// (PING_TO, e.g. 4143886289@tmomail.net). That ping arrives as a text, and an iPhone
// automation that watches for "KKLEAD" runs the shortcut right away.
import { connectLambda, getStore } from "@netlify/blobs";
import nodemailer from "nodemailer";
import { compose, loadSettings, queueOut } from "../lib/texts.mjs";

const FORM = "milwaukee-quote-request";
// Google Ads landing pages have their own form so their lead email can be short (owner, Dec 21, 2026).
// Netlify's own long notification email is limited to the main form; this function emails the short one.
const LP_FORM = "google-ads-quote";
const FORMS = [FORM, LP_FORM];

function phoneE164(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 11 && d[0] === "1") d = d.slice(1);
  return d.length === 10 ? "+1" + d : null;
}

function firstName(full) {
  const f = String(full || "").trim().split(/\s+/)[0] || "";
  return f ? f[0].toUpperCase() + f.slice(1) : "";
}

// Days from today (Chicago) to the booked date: 0 = same day, 1 = tomorrow, null = unknown
export function daysAhead(bookingDate, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(bookingDate || ""))) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(now).map((x) => [x.type, x.value]));
  const today = Date.parse(`${p.year}-${p.month}-${p.day}T12:00:00Z`), booked = Date.parse(`${bookingDate}T12:00:00Z`);
  return Math.round((booked - today) / 86400000);
}

// Booking confirmation wording (owner, Dec 1, 2026): the middle line promises only what will really happen.
//   2+ days ahead → day-before reminder (8 AM) is coming
//   tomorrow      → only the 7 AM day-of reminder is coming (the day-before run has passed)
//   same day      → no reminders; the crew texts when they're on the way
export function buildText(data, now = new Date(), settings = {}) {
  const first = firstName(data.full_name);
  const status = String(data.booking_status || "");
  if (status.startsWith("Booked online:")) {
    // 8 AM is the earliest bookable start, so an 8 AM booking is always the day's first job:
    // give a set arrival time, not a window (owner, Dec 14, 2026)
    const when = status.replace("Booked online:", "").trim()
      .replace(/\barrival 8(?::00)?(?: AM)?\s*[–-]\s*\d{1,2}(?::\d{2})?\s*(?:AM|PM)\b/, "arrival at 8 AM");
    const d = daysAhead(data.booking_date, now);
    // wording lives in netlify/lib/texts.mjs and can be edited in the crew app (Office → Texts)
    const key = d === 0 ? "confirm_today" : d === 1 ? "confirm_tomorrow" : "confirm_ahead";
    return { key, body: compose(key, { first, when }, settings) };
  }
  return { key: "form_reply", body: compose("form_reply", { first }, settings) };
}

async function sendPing(data) {
  const pass = process.env.GMAIL_APP_PASSWORD;
  const toAddr = process.env.PING_TO;
  if (!pass || !toAddr) { console.log("Ping skipped: GMAIL_APP_PASSWORD or PING_TO not set"); return; }
  const user = process.env.GMAIL_USER || "kazzykohauling@gmail.com";
  const name = firstName(data.full_name) || "Someone";
  const status = String(data.booking_status || "");
  const what = status.startsWith("Booked online:")
    ? "booked " + status.replace("Booked online:", "").trim()
    : "wants a call to schedule";
  try {
    const mail = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass } });
    await mail.sendMail({ from: user, to: toAddr, subject: "KKLEAD", text: `KKLEAD New lead: ${name} ${what}`.replace(/[–—]/g, "-").slice(0, 150) });
    console.log("Ping sent");
  } catch (e) {
    console.log("Ping failed:", e.message);
  }
}

// Short lead email for Google Ads landing page leads (owner approved this layout, Dec 21, 2026)
export function buildLeadEmail(data) {
  const f = (k) => String(data[k] == null ? "" : data[k]).replace(/\s+/g, " ").trim();
  const name = f("full_name") || "Someone";
  const first = name.split(" ")[0];
  const d = f("phone").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  const phone = d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : f("phone");
  const pref = f("contact_method");
  const prefTxt = { "Text message": "prefers text", "Phone call": "prefers a call", "Email": "prefers email" }[pref];
  const status = f("booking_status");
  const booked = status.startsWith("Booked online:");
  const lines = [name, phone + (prefTxt ? ` (${prefTxt})` : ""), `ZIP ${f("zip_code")}`];
  if (f("email")) lines.push(f("email"));
  if (booked) {
    lines.push(`Booked: ${status.replace("Booked online:", "").trim()}`);
    if (f("service_address")) lines.push(`Address: ${f("service_address")}`);
    if (f("load_size")) lines.push(`Size: ${f("load_size")}`);
  }
  lines.push(`Needs gone: ${f("job_description")}`);
  const photo = data.job_photo && (data.job_photo.url || (typeof data.job_photo === "string" && /^https?:/.test(data.job_photo) ? data.job_photo : ""));
  if (photo) lines.push(`Photo: ${photo}`);
  const extra = [];
  if (f("ad_keyword")) extra.push(`Keyword: ${f("ad_keyword")}`);
  return {
    subject: `Google Ads lead: ${first}${booked ? " – BOOKED" : ""} – ${f("zip_code")}`,
    text: lines.join("\n") + (extra.length ? "\n\n" + extra.join("\n") : ""),
  };
}

async function sendLeadEmail(data) {
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!pass) { console.log("Lead email skipped: GMAIL_APP_PASSWORD not set"); return; }
  const user = process.env.GMAIL_USER || "kazzykohauling@gmail.com";
  const to = process.env.LEAD_EMAIL_TO || "kazzykohauling@gmail.com";
  try {
    const { subject, text } = buildLeadEmail(data);
    const mail = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass } });
    await mail.sendMail({ from: `"Kazzy Website" <${user}>`, to, subject, text });
    console.log("Lead email sent");
  } catch (e) {
    console.log("Lead email failed:", e.message);
  }
}

export const handler = async (event) => {
  connectLambda(event);
  let payload = {};
  try { payload = JSON.parse(event.body || "{}").payload || {}; } catch (e) { return { statusCode: 200, body: "bad body" }; }
  if (payload.form_name && !FORMS.includes(payload.form_name)) return { statusCode: 200, body: "other form" };
  const data = payload.data || {};
  if (data["bot-field"]) return { statusCode: 200, body: "honeypot" };
  if (payload.form_name === LP_FORM) await sendLeadEmail(data);
  const to = phoneE164(data.phone);
  if (!to) return { statusCode: 200, body: "no valid phone" };

  // Lead Tracker (owner request, Dec 7, 2026): keep the full submission, booked or not
  try {
    const f = (k, n = 200) => String(data[k] == null ? "" : data[k]).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
    const booked = f("booking_status").startsWith("Booked online:");
    const created = new Date().toISOString(), id = `${Date.now()}_${to.slice(2)}`;
    await getStore("leads-history").setJSON(id, {
      id, created, channel: "Website Form", full_name: f("full_name", 80), phone: to.slice(2), email: f("email", 120),
      zip_code: f("zip_code", 10), service_county: f("service_county", 40), service_type: f("service_type", 60), load_size: f("load_size", 80),
      item_location: f("item_location", 120), item_location_other: f("item_location_other", 120), job_description: f("job_description", 1000),
      calculator_items: f("calculator_items", 600), estimated_price: f("estimated_price", 80), preferred_timing: f("preferred_timing", 80),
      schedule_method: f("schedule_method", 80), booking_date: f("booking_date", 10), booking_slot: f("booking_slot", 10),
      booking_status: f("booking_status", 120), service_address: f("service_address", 200), lead_source: f("lead_source", 200),
      ad_campaign: f("ad_campaign", 120), ad_keyword: f("ad_keyword", 120), first_page: f("first_page", 200), source_page: f("source_page", 80),
      heard_about: f("heard_about", 60), contact_method: f("contact_method", 30), status: booked ? "Booked" : "New",
    });
  } catch (e) { console.log("Lead Tracker save failed:", e.message); }

  // "Call me to schedule" leads go on the crew app's Callbacks list (owner request, Dec 3, 2026)
  if (!String(data.booking_status || "").startsWith("Booked online:")) {
    try {
      await getStore("crew-leads").setJSON(`${Date.now()}_${to.slice(2)}`, {
        name: String(data.full_name || "").slice(0, 80), phone: to.slice(2),
        service: String(data.service_type || "").slice(0, 60),
        what: String(data.load_size || data.estimated_price || data.job_description || "").replace(/\s+/g, " ").slice(0, 80),
        source: String(data.lead_source || "").slice(0, 80), heard: String(data.heard_about || "").slice(0, 60), contact: String(data.contact_method || "").slice(0, 30),
        created: new Date().toISOString(),
      });
    } catch (e) { console.log("Callback list save failed:", e.message); }
  }

  // Lambda-style functions can't use "strong" reads, so use the default store mode here.
  // text-queue (a newer-style function) reads with strong consistency, so new texts show up right away.
  const store = getStore("customer-texts");
  try {
    // Don't text the same number twice within 10 minutes (double submits)
    const { blobs } = await store.list();
    const recent = Date.now() - 10 * 60 * 1000;
    if (blobs.some((b) => b.key.endsWith(to) && Number(b.key.split("_")[0]) > recent)) {
      console.log("Skipped duplicate for number ending", to.slice(-4));
      return { statusCode: 200, body: "duplicate" };
    }
  } catch (e) {
    console.log("Duplicate check skipped:", e.message);
  }
  const settings = await loadSettings(false);
  const t = buildText(data, new Date(), settings);
  const result = await queueOut({ to, body: t.body, kind: t.key, name: data.full_name, strong: false, settings });
  console.log(`Text ${result} for number ending`, to.slice(-4));
  if (result === "queued") await sendPing(data);
  return { statusCode: 200, body: "queued" };
};
