// Crew app backend (kazzykohauling.com/crew), owner request Dec 3, 2026.
//   POST /api/crew/login      {pin}            -> sets a 1-year login cookie on this phone
//   GET  /api/crew/me                          -> 200 if logged in, 401 if not
//   GET  /api/crew/slots?date&service&estimate&loc&zip&county -> start times (staff may book short-notice times)
//   POST /api/crew/book       {...}            -> calendar event + optional confirmation text
//   GET  /api/crew/jobs                        -> every job from today through 120 days out
//   POST /api/crew/omw        {id, eta, by}    -> "on the way" text to that job's customer
//   POST /api/crew/eta        {id, lat, lng}   -> drive time to that job with live traffic (location is never saved)
//   GET  /api/crew/leads                       -> website "call me" leads not booked or dismissed
//   POST /api/crew/lead-done  {id}             -> remove a lead from the Callbacks list
//   GET|POST|PATCH /api/crew/lead-tracker      -> Lead Tracker (see netlify/lib/office.mjs)
//   GET  /api/crew/customers  -> every customer from the calendar, grouped, with map pins (netlify/lib/customers.mjs)
//   GET  /api/crew/qbo/status | qbo/connect | qbo/callback, POST qbo/disconnect, POST qbo/invoice -> QuickBooks
//        (Invoice button creates the invoice directly; see netlify/lib/quickbooks.mjs)
//
//   GET  /api/crew/bouncie/status | bouncie/connect | bouncie/callback, POST bouncie/disconnect -> truck GPS for the
//        live map link in the On way text (see netlify/lib/tracking.mjs)
//
// Netlify environment variables: CREW_PIN (the login PIN), plus the ones the booking form and
// texts already use (GOOGLE_SERVICE_ACCOUNT, GOOGLE_CALENDAR_ID, GMAIL_APP_PASSWORD, PING_TO).
// Changing CREW_PIN logs every phone out. Phone bookings never fire GA, the Meta pixel or Google Ads:
// this runs on the server and the crew page loads none of those tags.

import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import nodemailer from "nodemailer";
import { TZ, at, account, token, dayBlocks, dayLabel, hm, minOf, jobMinutes, startTimes, countyOfZip, countyOfText,
  windowText, arrivalMinutes, onsiteText, todayChicago } from "./booking.mjs";
import { buildText } from "./submission-created.mjs";
import { phoneOf, firstNameOf, SKIP_TITLE } from "./job-reminders.mjs";
import { compose, loadSettings, queueOut } from "../lib/texts.mjs";
import { buildCustomers, addPins } from "../lib/customers.mjs";
import * as QB from "../lib/quickbooks.mjs";
import { driveTime } from "../lib/drive.mjs";
import * as TRACK from "../lib/tracking.mjs";
import { AUTOMATIONS, DOCS, textsState, saveTemplate, toggleTemplate, setPaused, upcoming, skipText, textLog, leadTracker, logLead, updateLead } from "../lib/office.mjs";

const COOKIE = "kkcrew";
const CREW_HOURS = { lastStart: "20:00" }; // phone bookings can start as late as 8 PM (8–9 PM arrival); the website stops at 6 PM
const YEAR = 365 * 86400;
const LAKE_COLORS = new Set(["7", "9"]);
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const clean = (v, max) => String(v || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);

// ---------- login
function secret() {
  const pin = String(process.env.CREW_PIN || "").trim();
  if (!pin) return null;
  return crypto.createHash("sha256").update(`kkcrew|${pin}|${process.env.GOOGLE_SERVICE_ACCOUNT || ""}`).digest();
}
function sign(payload, key) { return crypto.createHmac("sha256", key).update(payload).digest("base64url"); }
function makeToken(key) {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + YEAR * 1000 })).toString("base64url");
  return `${payload}.${sign(payload, key)}`;
}
function loggedIn(req, key) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m || !key) return false;
  const [payload, sig] = m[1].split(".");
  if (!payload || !sig) return false;
  const good = sign(payload, key);
  if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return false;
  try { return JSON.parse(Buffer.from(payload, "base64url").toString()).exp > Date.now(); } catch { return false; }
}
async function tooManyTries(ip, failed) {
  // 10 wrong PINs per hour per network address, then a 1-hour lockout
  const store = getStore({ name: "crew-auth", consistency: "strong" });
  const k = `fail_${crypto.createHash("sha256").update(ip).digest("hex").slice(0, 16)}`;
  const rec = (await store.get(k, { type: "json" })) || { n: 0, t: Date.now() };
  if (Date.now() - rec.t > 3600000) { rec.n = 0; rec.t = Date.now(); }
  if (failed) { rec.n += 1; await store.setJSON(k, rec); }
  return rec.n >= 10;
}

// ---------- texts (same queue + KKLEAD ping as the website)
function e164(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 11 && d[0] === "1") d = d.slice(1);
  return d.length === 10 ? "+1" + d : null;
}
async function queueText(to, body, pingText, kind, name) {
  const result = await queueOut({ to, body, kind, name });
  if (result !== "queued") return result;
  const pass = process.env.GMAIL_APP_PASSWORD, toAddr = process.env.PING_TO;
  if (!pass || !toAddr) return result;
  const user = process.env.GMAIL_USER || "kazzykohauling@gmail.com";
  try {
    const mail = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass } });
    await mail.sendMail({ from: user, to: toAddr, subject: "KKLEAD", text: `KKLEAD ${pingText}`.replace(/[–—]/g, "-").slice(0, 150) });
  } catch (e) { console.log("Ping failed:", e.message); }
  return result;
}

const connectPage = (name, r) => new Response(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${name}</title>` +
  `<body style="font:16px system-ui,sans-serif;padding:32px 20px;text-align:center;color:#0f1f3d"><h2>${r.ok ? `✓ ${name} connected` : "Not connected"}</h2>` +
  `<p>${r.msg.replace(/[<>&]/g, "")}</p><p><a href="/crew" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:700">Back to the crew app</a></p></body>`,
  { status: r.ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

// ---------- calendar
async function listEvents(tok, fromDate, days) {
  const cal = process.env.GOOGLE_CALENDAR_ID, out = [];
  const end = new Date(`${fromDate}T12:00:00Z`); end.setUTCDate(end.getUTCDate() + days);
  let pageToken = "";
  do {
    const q = new URLSearchParams({ timeMin: at(fromDate, "00:00"), timeMax: at(end.toISOString().slice(0, 10), "00:00"),
      singleEvents: "true", orderBy: "startTime", maxResults: "250" });
    if (pageToken) q.set("pageToken", pageToken);
    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events?${q}`, { headers: { Authorization: `Bearer ${tok}` } });
    if (!res.ok) throw new Error(`events ${res.status}`);
    const data = await res.json();
    out.push(...(data.items || []));
    pageToken = data.nextPageToken || "";
  } while (pageToken && out.length < 1000);
  return out;
}
const ymdChicago = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const minuteChicago = (d) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value])); return Number(p.hour) * 60 + Number(p.minute); };
function fullNameOf(ev) {
  const m = String(ev.description || "").match(/^Name:\s*([^\n]+)/im);
  if (m) return m[1].trim();
  const t = String(ev.summary || "").split(/\s+[-–—]\s+/).map((x) => x.trim()).filter(Boolean);
  if (t.length >= 2 && /^(junk|light|property|estate|curbside|demo|cleanout)/i.test(t[0])) return t[1];
  return t[0] || "Job";
}
function jobOf(ev) {
  const desc = String(ev.description || "");
  // "Steve - Wohlfeil": a single capitalized word after the dash is a last name, not the job
  const parts = String(ev.summary || "").split(/\s+[-–—]\s+/).map((x) => x.trim()).filter(Boolean);
  const lastName = !/^Name:/im.test(desc) && parts.length === 2 && /^[A-Z][a-z'’]+$/.test(parts[1]) ? parts[1] : "";
  const price = (desc.match(/\$\s?[\d,]+/) || [""])[0].replace(/\s/g, "");
  const items = (desc.match(/^Items:\s*([^\n]+)/im) || desc.match(/^Items located:\s*([^\n]+)/im) || [])[1];
  const service = (desc.match(/^Service:\s*([^\n]+)/im) || [])[1];
  const email = clean((desc.match(/^Email:\s*(\S+@\S+)/im) || [])[1], 120);
  const what = clean(items || service || (lastName ? "" : parts.slice(1).find((x) => !/\d{3}.*\d{4}/.test(x))) || "", 80);
  const start = new Date(ev.start.dateTime), end = new Date(ev.end.dateTime);
  const phone = phoneOf(ev, true);
  return { id: ev.id, date: ymdChicago(start), start: minuteChicago(start), end: minuteChicago(end), title: ev.summary || "",
    name: clean(fullNameOf(ev) + (lastName ? " " + lastName : ""), 60), first: firstNameOf(ev), phone: phone ? phone.digits : "", address: clean(ev.location || "", 160),
    what, price, service: QB.itemForService(service || parts[0] || ""), email, noTexts: SKIP_TITLE.test(ev.summary || "") };
}

// Who is in the way of a taken time: the first name on the job it overlaps (with the same 30-minute
// different-county gap the scheduler uses), "Busy" for personal or all-day events, "Past" for times already gone
function whoHas(date, slot, minutes, county, blocks) {
  const start = Date.parse(at(date, slot)), end = start + minutes * 60000;
  const hit = blocks.filter((b) => {
    const buf = b.allDay || b.estimate || (county && b.county && county === b.county) ? 0 : 30 * 60000;
    return b.start < end + buf && b.end + buf > start;
  }).sort((a, b) => (a.allDay - b.allDay) || (Math.abs(a.start - start) - Math.abs(b.start - start)))[0];
  if (!hit) return { who: start <= Date.now() ? "Past" : "" };
  const ev = hit.ev || {};
  // The job's real time (what it actually blocks), and whether this start time falls inside it or is only
  // blocked because a new job would run into it / the travel gap ("near")
  const jStart = hit.allDay ? 0 : minuteChicago(new Date(hit.start)), jEnd = hit.allDay ? 1440 : minuteChicago(new Date(hit.end));
  const job = hit.allDay ? "all day" : windowText(jStart, jEnd), near = hit.allDay ? "" : start < hit.start ? "before" : start >= hit.end ? "after" : "";
  const extra = { job, near, jid: ev.id || "" };
  if (hit.allDay || (!phoneOf(ev) && !ev.location)) return { who: "Busy", ...extra };
  const first = firstNameOf(ev) || String(ev.summary || "").trim().split(/\s+/)[0] || "";
  return { who: clean(/^(junk|light|property|estate|curbside|demo|cleanout|estimate)/i.test(first) ? fullNameOf(ev).split(/\s+/)[0] : first, 12) || "Booked", est: !!hit.estimate, ...extra };
}

// ---------- handler
export default async (req) => {
  const url = new URL(req.url), route = url.pathname.replace(/^\/api\/crew\/?/, "").replace(/\/$/, "");
  const key = secret();
  if (!key) return json({ error: "The crew app isn't set up yet (CREW_PIN missing)." }, 503);

  if (route === "login" && req.method === "POST") {
    const ip = req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for") || "unknown";
    if (await tooManyTries(ip, false)) return json({ error: "Too many wrong PINs. Try again in an hour." }, 429);
    const b = await req.json().catch(() => ({}));
    const pin = String(b.pin || ""), want = String(process.env.CREW_PIN || "").trim();
    const ok = pin.length === want.length && crypto.timingSafeEqual(Buffer.from(pin), Buffer.from(want));
    if (!ok) { await tooManyTries(ip, true); return json({ error: "Wrong PIN." }, 401); }
    return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${makeToken(key)}; Path=/api/crew; Max-Age=${YEAR}; HttpOnly; Secure; SameSite=Strict` });
  }
  // Intuit sends the browser back here after "Connect QuickBooks"; the login cookie isn't sent on that
  // cross-site redirect, so the one-time state from qbo/connect is checked instead (netlify/lib/quickbooks.mjs)
  if (route === "qbo/callback" && req.method === "GET") {
    const r = QB.configured() ? await QB.finishConnect(url.searchParams) : { ok: false, msg: "QuickBooks keys aren't set up in Netlify yet." };
    const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>QuickBooks</title>` +
      `<body style="font:16px system-ui,sans-serif;padding:32px 20px;text-align:center;color:#0f1f3d"><h2>${r.ok ? "✓ QuickBooks connected" : "Not connected"}</h2>` +
      `<p>${r.msg.replace(/[<>&]/g, "")}</p><p><a href="/crew" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:700">Back to the crew app</a></p></body>`;
    return new Response(page, { status: r.ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (route === "bouncie/callback" && req.method === "GET") // same one-time state check as QuickBooks
    return connectPage("Bouncie", TRACK.configured() ? await TRACK.finishConnect(url.searchParams) : { ok: false, msg: "Bouncie keys aren't set up in Netlify yet." });
  if (!loggedIn(req, key)) return json({ error: "login" }, 401);
  if (route === "me") return json({ ok: true });

  // ---------- Bouncie truck GPS (live map link in the On way text)
  if (route.startsWith("bouncie/")) {
    if (route === "bouncie/status" && req.method === "GET") return json(await TRACK.status());
    if (!TRACK.configured()) return json({ error: "Bouncie keys aren't set up in Netlify yet (BOUNCIE_CLIENT_ID, BOUNCIE_CLIENT_SECRET)." }, 503);
    if (route === "bouncie/connect" && req.method === "GET") return new Response(null, { status: 302, headers: { location: await TRACK.connectUrl(), "cache-control": "no-store" } });
    if (route === "bouncie/disconnect" && req.method === "POST") { await TRACK.disconnect(); return json({ ok: true }); }
    return json({ error: "Not found" }, 404);
  }

  // ---------- QuickBooks (no Google Calendar needed)
  if (route.startsWith("qbo/")) {
    if (route === "qbo/status" && req.method === "GET") return json(await QB.status());
    if (!QB.configured()) return json({ error: "QuickBooks keys aren't set up in Netlify yet (QBO_CLIENT_ID, QBO_CLIENT_SECRET)." }, 503);
    if (route === "qbo/connect" && req.method === "GET") return new Response(null, { status: 302, headers: { location: await QB.connectUrl(), "cache-control": "no-store" } });
    if (route === "qbo/disconnect" && req.method === "POST") { await QB.disconnect(); return json({ ok: true }); }
    if (route === "qbo/invoice" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const r = await QB.createInvoice({ jobId: clean(b.jobId, 200), name: clean(b.name, 80), phone: clean(b.phone, 30), address: clean(b.address, 200),
        email: clean(b.email, 120), description: clean(b.description, 300), amount: clean(b.amount, 20), tip: clean(b.tip, 10), service: clean(b.service, 60), by: clean(b.by, 20),
        customerId: clean(b.customerId, 20), newCustomer: !!b.newCustomer, force: !!b.force });
      return json(r.body, r.status);
    }
    return json({ error: "Not found" }, 404);
  }

  const acct = account();
  if (acct.problem) return json({ error: acct.problem }, 503);

  try {
    if (route === "slots" && req.method === "GET") {
      const date = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < todayChicago()) return json({ error: "Pick today or a later date." }, 400);
      const minutes = url.searchParams.get("ev") === "1" ? 30 : jobMinutes(url.searchParams.get("service"), url.searchParams.get("estimate"), url.searchParams.get("loc"));
      const county = countyOfZip(url.searchParams.get("zip")) || countyOfText(`${url.searchParams.get("county") || ""} ${url.searchParams.get("addr") || ""}`);
      const blocks = await dayBlocks(await token(acct), date);
      const slots = startTimes(date, minutes, county, blocks, Date.now(), CREW_HOURS).map((t) => {
        const ok = t.available || t.soon;
        return ok ? { id: t.id, label: t.label, ok } : { id: t.id, label: t.label, ok, ...whoHas(date, t.id, minutes, county, blocks) };
      });
      return json({ date, day: dayLabel(date), minutes, onsite: onsiteText(minutes), slots });
    }

    if (route === "book" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const name = clean(b.name, 80), phone = clean(b.phone, 30), address = clean(b.address, 200);
      const service = clean(b.service, 60) || "Junk Removal", date = clean(b.date, 10), slot = clean(b.slot, 5);
      const by = clean(b.by, 20) || "Ben", heard = clean(b.heard, 60), zip = clean(b.zip, 10);
      if (name.length < 2 || !e164(phone) || address.length < 5) return json({ error: "Fill in the name, a 10-digit phone number and the address." }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < todayChicago()) return json({ error: "Pick today or a later date." }, 400);
      if (!/^\d{2}:\d{2}$/.test(slot)) return json({ error: "Pick a time." }, 400);
      const county = countyOfZip(zip) || countyOfText(`${b.county || ""} ${address}`);
      const minutes = b.estVisit ? 30 : jobMinutes(service, b.estimate, b.location); // estimate visits take 30 minutes
      const tok = await token(acct);
      const open = startTimes(date, minutes, county, await dayBlocks(tok, date), Date.now(), CREW_HOURS).find((t) => t.id === slot);
      if (!open || !(open.available || open.soon)) return json({ error: "That time was just taken. Pick another time.", taken: true }, 409);
      const startMin = minOf(slot), arrival = windowText(startMin, startMin + arrivalMinutes(minutes));
      const flags = [b.estVisit && "Estimate", b.noTexts && "No texts"].filter(Boolean);
      const lines = [
        `Name: ${name}`, `Phone: ${phone}`, b.email && `Email: ${clean(b.email, 120)}`, `Address: ${address}`,
        zip && `ZIP: ${zip}`, county && `County: ${county}`, `Service: ${service}`,
        b.items && `Items: ${clean(b.items, 300)}`, b.estimate && `Estimate: ${clean(b.estimate, 80)}`,
        `Customer told: arrival ${arrival}, ${onsiteText(minutes)} on site`,
        `How they heard: ${heard || "Not asked"}`, "", `Booked by phone (${by}) in the crew app`,
      ].filter(Boolean);
      const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(process.env.GOOGLE_CALENDAR_ID)}/events`, {
        method: "POST", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          summary: [service, name, phone, ...flags].join(" – "),
          location: zip && !address.includes(zip) ? `${address} ${zip}` : address,
          description: lines.join("\n"),
          start: { dateTime: at(date, slot), timeZone: TZ }, end: { dateTime: at(date, hm(startMin + minutes)), timeZone: TZ },
        }),
      });
      if (!res.ok) throw new Error(`insert ${res.status}`);
      const when = `${dayLabel(date)}, arrival ${arrival}`;
      // Lead Tracker: remember every phone booking (never blocks the booking)
      try {
        const d10 = e164(phone).slice(2);
        await getStore({ name: "crew-bookings", consistency: "strong" }).setJSON(`${Date.now()}_${d10}`, {
          created: new Date().toISOString(), channel: "Phone Call", full_name: name, phone: d10, email: clean(b.email, 120),
          zip_code: zip, service_county: county || "", service_type: service, estimated_price: clean(b.estimate, 80),
          job_description: clean(b.items, 300), booking_date: date, booking_slot: slot, booking_status: `Booked by phone: ${when}`,
          service_address: address, heard_about: heard, lead_source: "", booked_by: by, estimate_visit: !!b.estVisit, status: "Booked",
        });
      } catch (e) { console.log("Lead Tracker save failed:", e.message); }
      let texted = false;
      if (b.sendText && !b.noTexts) {
        const settings = await loadSettings();
        // Estimate visits get their own wording: no reminder is promised, because estimates get no reminder texts
        const t = b.estVisit
          ? { key: "confirm_estimate", body: compose("confirm_estimate", { first: (name.trim().split(/\s+/)[0] || ""), when: `${dayLabel(date)}, between ${arrival}` }, settings) }
          : buildText({ full_name: name, booking_status: `Booked online: ${when}`, booking_date: date }, new Date(), settings);
        await queueText(e164(phone), t.body, `Phone booking: ${name.split(/\s+/)[0]} ${when}`, t.key, name);
        texted = true;
      }
      return json({ ok: true, when, texted });
    }

    if (route === "jobs" && req.method === "GET") {
      const events = await listEvents(await token(acct), todayChicago(), 120);
      const sent = getStore({ name: "crew-omw", consistency: "strong" });
      const jobs = [];
      for (const ev of events) {
        if (ev.status === "cancelled" || !ev.start?.dateTime || !ev.end?.dateTime || LAKE_COLORS.has(String(ev.colorId || ""))) continue;
        const j = jobOf(ev);
        if (!j.phone && !j.address) continue; // personal events (no customer phone or address)
        j.omwSent = !!(await sent.get(ev.id));
        jobs.push(j);
      }
      // Today's jobs that already got a QuickBooks invoice from the Invoice button
      if (QB.configured()) {
        try { const inv = await QB.invoicedJobs(jobs.filter((j) => j.date === todayChicago()).map((j) => j.id)); for (const j of jobs) if (inv[j.id]) j.invoice = inv[j.id]; }
        catch (e) { console.log("Invoice lookup failed:", e.message); }
      }
      return json({ today: todayChicago(), jobs });
    }

    // On way button (Dec 22, 2026): drive time from the phone's location to the job, live traffic included.
    // Google Routes API with the same key as the address search; the location is used once and never saved.
    if (route === "eta" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const id = clean(b.id, 200), lat = Number(b.lat), lng = Number(b.lng);
      if (!id || typeof b.lat !== "number" || typeof b.lng !== "number" || !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return json({ error: "No location from this phone." }, 400);
      const key = process.env.GOOGLE_PLACES_API_KEY;
      if (!key) return json({ error: "Drive times aren't set up." }, 503);
      const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(process.env.GOOGLE_CALENDAR_ID)}/events/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${await token(acct)}` } });
      if (!r.ok) return json({ error: "Couldn't find that job." }, 404);
      const address = clean((await r.json()).location || "", 160);
      if (address.length < 5) return json({ error: "This job has no address." }, 400);
      const trip = await driveTime(lat, lng, /\bWI\b|Wisconsin/i.test(address) ? address : `${address}, WI`, key);
      if (trip.error) return json({ error: trip.error }, trip.status);
      const { secs, meters } = trip;
      // The text always says the next 5-minute mark up (23 min drive -> 25)
      return json({ minutes: Math.max(5, Math.ceil(secs / 300) * 5), drive: Math.max(1, Math.ceil(secs / 60)), miles: Math.round(meters / 160.934) / 10 });
    }

    if (route === "omw" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const id = clean(b.id, 200), eta = clean(b.eta, 20), by = clean(b.by, 20) || "Ben";
      const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(process.env.GOOGLE_CALENDAR_ID)}/events/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${await token(acct)}` } });
      if (!r.ok) return json({ error: "Couldn't find that job." }, 404);
      const ev = await r.json(), phone = phoneOf(ev, true);
      if (!phone) return json({ error: "That job has no customer phone number." }, 400);
      const first = firstNameOf(ev);
      const mins = parseInt(eta, 10);
      if (!/^now$/i.test(eta) && !(mins >= 1 && mins <= 180)) return json({ error: "Pick a time, 1 to 180 minutes." }, 400);
      const arrive = /^now$/i.test(eta) ? "in a few minutes" : `in approximately ${mins} minute${mins === 1 ? "" : "s"}`;
      // Live map link. Any problem (Bouncie not connected, address not found, truck not with this phone) = the normal text without a link
      const settings = await loadSettings();
      const track = settings.paused || settings.off?.omw ? {} : await TRACK.startTrack({ eventId: ev.id, address: ev.location, minutes: mins || 5, phone: b.at }).catch((e) => { console.error("Live map link:", e.message); return {}; });
      const vars = { first, sender: by, eta: arrive, track: track.url ? `Track us live: ${track.url}` : "" };
      const said = compose("omw", vars, settings);
      const body = track.url && !said.includes(track.url) ? `${said} ${vars.track}` : said; // wording edited in Office without {track}
      const sentAs = await queueText(phone.e164, body, `On my way: ${first || "customer"}`, "omw", fullNameOf(ev));
      if (sentAs === "held") return json({ error: "Not sent: automatic texts are paused or this text is turned off (Office → Texts)." }, 409);
      await getStore({ name: "crew-omw", consistency: "strong" }).setJSON(ev.id, { at: new Date().toISOString(), eta });
      return json({ ok: true, tracking: !!track.url });
    }

    if (route === "leads" && req.method === "GET") {
      const store = getStore({ name: "crew-leads", consistency: "strong" });
      const { blobs } = await store.list();
      const leads = [];
      for (const bl of blobs) { const l = await store.get(bl.key, { type: "json" }); if (l && !l.done) leads.push({ id: bl.key, ...l }); }
      if (leads.length) {
        // Hide leads that already have a job on the calendar (same phone), from 14 days back to 120 days ahead
        const back = new Date(); back.setDate(back.getDate() - 14);
        const events = await listEvents(await token(acct), ymdChicago(back), 134);
        const booked = new Set(events.map((ev) => phoneOf(ev)?.digits).filter(Boolean));
        for (let i = leads.length - 1; i >= 0; i--) if (booked.has(leads[i].phone)) leads.splice(i, 1);
      }
      leads.sort((a, b) => String(a.created).localeCompare(String(b.created)));
      return json({ leads });
    }

    if (route === "lead-done" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const store = getStore({ name: "crew-leads", consistency: "strong" });
      const k = clean(b.id, 100), l = await store.get(k, { type: "json" });
      if (l) await store.setJSON(k, { ...l, done: new Date().toISOString() });
      return json({ ok: true });
    }

    // ---------- Office (owner request, Dec 4, 2026): home, texts, automations & documents
    const reply = (r) => json(r.body, r.status);
    if (route === "customers" && req.method === "GET") {
      // Every Kazzy & Ko calendar job since Jan 1, 2026 (plus booked jobs up to 90 days ahead), grouped into customers
      const today = todayChicago();
      const days = Math.ceil((Date.parse(today) - Date.parse("2026-01-01")) / 864e5) + 90;
      const events = await listEvents(await token(acct), "2026-01-01", days);
      const jobs = events.filter((ev) => ev.status !== "cancelled" && ev.start?.dateTime && ev.end?.dateTime &&
        !LAKE_COLORS.has(String(ev.colorId || "")) && (phoneOf(ev) || ev.location)).map(jobOf);
      const customers = buildCustomers(jobs, today, countyOfZip, countyOfText);
      const pending = await addPins(customers);
      return json({ customers, pending, since: "2026-01-01" });
    }
    if (route === "office" && req.method === "GET") {
      const today = todayChicago();
      const events = await listEvents(await token(acct), today, 1);
      const jobsToday = events.filter((ev) => ev.status !== "cancelled" && ev.start?.dateTime && !LAKE_COLORS.has(String(ev.colorId || "")) && (phoneOf(ev) || ev.location)).length;
      const leadStore = getStore({ name: "crew-leads", consistency: "strong" });
      let callbacks = 0;
      for (const bl of (await leadStore.list()).blobs) { const l = await leadStore.get(bl.key, { type: "json" }); if (l && !l.done) callbacks++; }
      const s = await loadSettings();
      return json({ today, jobsToday, callbacks, paused: !!s.paused, automations: AUTOMATIONS, docs: DOCS });
    }
    if (route === "texts/state" && req.method === "GET") return json(await textsState());
    if (route === "texts/template" && req.method === "POST") return reply(await saveTemplate(await req.json().catch(() => ({}))));
    if (route === "texts/toggle" && req.method === "POST") return reply(await toggleTemplate(await req.json().catch(() => ({}))));
    if (route === "texts/pause" && req.method === "POST") return reply(await setPaused(await req.json().catch(() => ({}))));
    if (route === "texts/skip" && req.method === "POST") return reply(await skipText(await req.json().catch(() => ({}))));
    if (route === "texts/log" && req.method === "GET") return json(await textLog(url.searchParams.get("q") || "", Math.min(100, Number(url.searchParams.get("limit")) || 30)));
    if (route === "texts/upcoming" && req.method === "GET") {
      const from = new Date(); from.setDate(from.getDate() - 1);
      return json(await upcoming(await listEvents(await token(acct), ymdChicago(from), 4)));
    }

    if (route === "lead-tracker") {
      if (req.method === "GET") return json(await leadTracker());
      const b = await req.json().catch(() => ({}));
      if (req.method === "POST") return reply(await logLead(b, b.by));
      if (req.method === "PATCH") return reply(await updateLead(b, b.by));
    }

    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong talking to Google Calendar. Try again.", detail: String(e && e.message || e) }, 502);
  }
};

export const config = { path: "/api/crew/*" };
