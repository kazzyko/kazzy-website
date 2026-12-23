// Customer reminder texts for scheduled jobs (owner request, Nov 30, 2026).
// Runs every hour; only does anything at 7 AM and 8 AM Chicago time.
//   8 AM: "we're scheduled for tomorrow" reminder for every job tomorrow (moved from 6 PM, owner, Nov 30)
//   7 AM: "our crew has you scheduled today" heads-up for jobs starting 7:30 AM or later (owner, Dec 3, 2026)
//   The day's first job gets a set arrival time (start of its window) instead of a window
// Texts go into the same queue as the form auto-text ("customer-texts"), and a KKLEAD ping
// makes the business iPhone Shortcut send them from 414-388-6289 right away.
//
// Which events get a reminder:
//   - timed events on GOOGLE_CALENDAR_ID with a customer phone number in the title or notes
//   - not blue lake jobs (Peacock 7 / Blueberry 9), not all-day events, not cancelled
//   - not the owners'/agency phones
// Each event gets each reminder once (remembered in the "job-reminders" blob store).

import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import nodemailer from "nodemailer";
import { compose, loadSettings, queueOut } from "../lib/texts.mjs";

const TZ = "America/Chicago";
const LAKE_COLORS = new Set(["7", "9"]);
// Estimate visits and anything the owners mark "no text" get no reminders (owner request, Nov 30).
// Title only: online bookings have "Website estimate: $…" in their notes and still get reminders.
export const SKIP_TITLE = /\b(estim\w*|est|quotes?|site\s*visit|walk\s*-?\s*through|no\s*texts?)\b/i;
const SKIP_PHONES = new Set(["4143886289", "7154121450", "2622084725", "2625106786", "1234567890"]);
export const EXACT_NOTE = /^\s*arrival:\s*exact\b/im; // notes line that forces a set arrival time
const MORNING_MIN_START_MINUTE = 7 * 60 + 30; // 7 AM heads-up for jobs starting 7:30 AM or later (owner, Dec 3, 2026)
const minuteOf = (d) => { const p = parts(d); return Number(p.hour) * 60 + Number(p.minute); };
const FRESH_BOOKING_HOURS = 6;     // no evening reminder if the job was booked in the last 6 hours

// ---------- time helpers
const parts = (d) => Object.fromEntries(new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
}).formatToParts(d).map((p) => [p.type, p.value]));
const ymd = (d) => { const p = parts(d); return `${p.year}-${p.month}-${p.day}`; };
const hourOf = (d) => Number(parts(d).hour);
function offset(date) {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" })
    .formatToParts(new Date(`${date}T18:00:00Z`)).find((p) => p.type === "timeZoneName").value;
  const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  return m ? `${m[1]}${m[2].padStart(2, "0")}:${m[3] || "00"}` : "-06:00";
}
function addDays(date, n) {
  const t = new Date(`${date}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
function clock(d) {
  const p = parts(d), h = Number(p.hour), m = p.minute;
  return { n: `${h % 12 || 12}${m === "00" ? "" : ":" + m}`, ap: h < 12 ? "AM" : "PM" };
}
export function windowLabel(start, end) {
  const a = clock(start);
  if (!(end > start)) return `${a.n} ${a.ap}`;
  const b = clock(end);
  return a.ap === b.ap ? `${a.n}–${b.n} ${b.ap}` : `${a.n} ${a.ap}–${b.n} ${b.ap}`;
}
const dayLabel = (date) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" })
  .format(new Date(`${date}T12:00:00Z`));

// ---------- reading the event
// own = true (crew app buttons only): one of our own numbers counts when it is on the "Phone:" line, so we can book a
// job for ourselves and test the On way text. Automatic texts still skip our own numbers.
export function phoneOf(ev, own = false) {
  const text = `${ev.description || ""}\n${ev.summary || ""}`;
  const labeled = text.match(/Phone:\s*([^\n]+)/i);
  const candidates = [labeled && labeled[1], ...(text.match(/(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}/g) || [])].filter(Boolean);
  for (const c of candidates) {
    let d = String(c).replace(/\D/g, "");
    if (d.length === 11 && d[0] === "1") d = d.slice(1);
    if (d.length === 10 && !SKIP_PHONES.has(d)) return { digits: d, e164: "+1" + d };
  }
  const mine = own && labeled ? labeled[1].replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "") : "";
  if (mine.length === 10) return { digits: mine, e164: "+1" + mine };
  return null;
}
// Words that mean the start of a title is a job description, not a customer's name
const NOT_A_NAME = /^(junk|removal|garage|cleanouts?|clean|cleaning|estimates?|estim\w*|est|quotes?|demo|demolition|light|haul|hauling|pickup|pick|couch|sofa|mattress(es)?|appliances?|furniture|property|basement|attic|shed|deck|fence|hot|tub|piano|pianos|pool|table|trailer|load|curbside|driveway|yard|debris|estate|office|rental|job|no|text|lake|weeds?|site|visit|walk|the|a|an|and|full|half|quarter|bed|tv|fridge|washer|dryer|stove|mr|mrs|ms|miss|dr|sir|maam)$/i;
// First name for the greeting (owner rules, Dec 1, 2026):
//   1. a "Name: First Last" line in the notes (online bookings add it), else
//   2. the words BEFORE the first dash in the title ("Karri Burnt - garage cleanout"), when they look like a name:
//      1–3 words, letters only, none of them a job word. No dash = no name (never guess "Hi Garage").
export function firstNameOf(ev) {
  const fix = (f) => (/^[A-Za-z][A-Za-z'’]*$/.test(f) ? f.toLowerCase().replace(/(^|['’])([a-z])/g, (x, a, b) => a + b.toUpperCase()) : "");
  const m = String(ev.description || "").match(/^Name:\s*([^\n]+)/im);
  if (m) return fix(m[1].trim().split(/\s+/)[0] || "");
  const t = String(ev.summary || "").match(/^\s*([^-–—]+?)\s*[-–—]/);
  if (!t) return "";
  const words = t[1].trim().split(/\s+/);
  if (words.length < 1 || words.length > 3) return "";
  if (!words.every((w) => /^[A-Za-z][A-Za-z'’.]*$/.test(w) && !NOT_A_NAME.test(w.replace(/\.$/, "")))) return "";
  return fix(words[0].replace(/\.$/, ""));
}

export function buildReminder(mode, ev, date, firstOfDay = false, settings = {}) {
  const name = firstNameOf(ev);
  const start = new Date(ev.start.dateTime), end = new Date(ev.end.dateTime);
  // The day's first job gets a set arrival time (the start of its window), not a window.
  // Owners can force a set time for any job with an "Arrival: exact" line in the notes (owner, Dec 2, 2026).
  const exact = firstOfDay || !(end > start) || EXACT_NOTE.test(ev.description || "");
  // Arrival window (owner, Dec 1): 30 min for jobs booked 30 min or less, otherwise 1 hour from the start.
  // The calendar event still covers the whole job; customers only hear when we'll arrive.
  const arrivalEnd = new Date(start.getTime() + Math.min(end - start, 60 * 60000));
  const when = exact ? windowLabel(start, start) : windowLabel(start, arrivalEnd);
  const first = name;
  // wording lives in netlify/lib/texts.mjs and can be edited in the crew app (Office → Texts)
  if (mode === "evening") {
    const arrival = exact ? `an arrival time of ${when}` : `an arrival window of ${when}`;
    return { key: "remind_day_before", body: compose("remind_day_before", { first, day: dayLabel(date), arrival }, settings) };
  }
  if (exact) return { key: "remind_morning_first", body: compose("remind_morning_first", { first, time: when }, settings) };
  return { key: "remind_morning", body: compose("remind_morning", { first, window: when }, settings) };
}

const name0 = (ev) => { const m = String(ev.description || "").match(/^Name:\s*([^\n]+)/im); return m ? m[1].trim() : String(ev.summary || "").split(/[-–—]/)[0].trim(); };

// Decide which events get which reminder (pure, so it can be tested without Google)
export function pickReminders(mode, events, date, now = new Date(), settings = {}) {
  const out = [];
  // Customer jobs that day: timed, not cancelled, not lake jobs, with a customer phone
  const jobs = events.filter((ev) => ev.status !== "cancelled" && ev.start?.dateTime && ev.end?.dateTime
    && !LAKE_COLORS.has(String(ev.colorId || "")) && !SKIP_TITLE.test(ev.summary || "")
    && ymd(new Date(ev.start.dateTime)) === date && phoneOf(ev))
    .sort((a, b) => new Date(a.start.dateTime) - new Date(b.start.dateTime));
  const firstStart = jobs.length ? new Date(jobs[0].start.dateTime).getTime() : null;
  for (const ev of jobs) {
    const start = new Date(ev.start.dateTime);
    const phone = phoneOf(ev);
    if (mode === "morning" && minuteOf(start) < MORNING_MIN_START_MINUTE) continue;
    if (mode === "evening" && ev.created && now - new Date(ev.created) < FRESH_BOOKING_HOURS * 3600000) continue;
    const r = buildReminder(mode, ev, date, start.getTime() === firstStart, settings);
    out.push({ id: ev.id, to: phone.e164, body: r.body, kind: r.key, name: name0(ev), start: ev.start.dateTime });
  }
  return out;
}

// ---------- Google Calendar (same service account as the booking form)
function account() {
  const a = JSON.parse((process.env.GOOGLE_SERVICE_ACCOUNT || "").trim());
  return { email: a.client_email, key: a.private_key.replace(/\\n/g, "\n") };
}
async function token(acct) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: acct.email, scope: "https://www.googleapis.com/auth/calendar",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  })}`;
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(acct.key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`auth ${res.status}`);
  return (await res.json()).access_token;
}
async function eventsOn(date) {
  const cal = process.env.GOOGLE_CALENDAR_ID;
  const q = new URLSearchParams({
    timeMin: `${date}T00:00:00${offset(date)}`, timeMax: `${addDays(date, 1)}T00:00:00${offset(addDays(date, 1))}`,
    singleEvents: "true", orderBy: "startTime", maxResults: "100",
  });
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events?${q}`, {
    headers: { Authorization: `Bearer ${await token(account())}` },
  });
  if (!res.ok) throw new Error(`events ${res.status}`);
  return (await res.json()).items || [];
}

// ---------- KKLEAD ping (same Gmail settings as the form auto-text)
async function sendPing(text) {
  const pass = process.env.GMAIL_APP_PASSWORD, toAddr = process.env.PING_TO;
  if (!pass || !toAddr) { console.log("Ping skipped: GMAIL_APP_PASSWORD or PING_TO not set"); return; }
  const user = process.env.GMAIL_USER || "kazzykohauling@gmail.com";
  const mail = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass } });
  await mail.sendMail({ from: user, to: toAddr, subject: "KKLEAD", text: `KKLEAD ${text}`.slice(0, 150) });
}

export default async () => {
  const now = new Date();
  const h = hourOf(now), today = ymd(now);
  const mode = h === 8 ? "evening" : h === 7 ? "morning" : null;
  if (!mode) return new Response("not reminder time");
  const date = mode === "evening" ? addDays(today, 1) : today;

  const settings = await loadSettings();
  const picks = pickReminders(mode, await eventsOn(date), date, now, settings);
  const sent = getStore({ name: "job-reminders", consistency: "strong" });
  let queued = 0;
  for (const p of picks) {
    const key = `${date}_${mode}_${p.id}`;
    if (await sent.get(key)) continue;
    const result = await queueOut({ to: p.to, body: p.body, kind: p.kind, name: p.name, settings });
    await sent.set(key, result === "queued" ? new Date().toISOString() : `held ${new Date().toISOString()}`);
    if (result === "queued") queued++;
    console.log(`Queued ${mode} reminder for number ending ${p.to.slice(-4)}`);
  }
  if (queued) {
    try { await sendPing(`${queued} job reminder text${queued > 1 ? "s" : ""} ready (${mode})`); console.log("Ping sent"); }
    catch (e) { console.log("Ping failed:", e.message); }
  }
  return new Response(`${mode}: ${queued} queued of ${picks.length}`);
};

export const config = { schedule: "@hourly" };
