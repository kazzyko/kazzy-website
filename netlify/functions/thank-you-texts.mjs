// Thank-you / Google review texts after a finished job (owner request, Dec 1, 2026).
//
// Two parts work together:
//   1. A scheduled Claude task (6:32 PM and 6:21 AM Chicago) checks each junk job on the calendar against
//      QuickBooks (was it actually done?) and the Google review emails (did they already review?), then
//      writes ONE line into the calendar event's notes:
//        Thank-you: ASK     → job done, no review found        → review-request text
//        Thank-you: THANKS  → job done, 4–5 star review found  → thanks-for-your-review text
//        Thank-you: HOLD …  → 1–3 star review found           → no text (owners reach out themselves)
//        Thank-you: WAIT …  → no QuickBooks receipt yet         → checked again next morning
//        Thank-you: SKIP …  → still no receipt next morning     → no text
//      Owners can type "Thank-you: ASK" (or THANKS) into an event themselves to send one manually.
//   2. This function (every 15 minutes) queues the texts for events marked ASK or THANKS:
//        7:00 PM–9:59 PM  → today's jobs that ended before 7 PM
//        6:45 AM–11:59 AM → yesterday's jobs (jobs ending 7 PM or later, and late receipts)
//      Texts go into the same "customer-texts" queue as the other auto-texts, and a KKLEAD ping makes the
//      business iPhone Shortcut send them from 414-388-6289. Each event is thanked once ("thank-you-texts" store).

import { getStore } from "@netlify/blobs";
import nodemailer from "nodemailer";
import crypto from "node:crypto";
import { phoneOf, firstNameOf } from "./job-reminders.mjs";

const TZ = "America/Chicago";
const LAKE_COLORS = new Set(["7", "9"]);
const SKIP_TITLE = /\b(estim\w*|est|quotes?|site\s*visit|walk\s*-?\s*through|no\s*texts?)\b/i;
// Owner's Google review short link (Dec 1, 2026) — same listing as place ID ChIJe7CLNLQEqEcRs8-cMupO21Y
export const REVIEW_LINK = (process.env.GOOGLE_REVIEW_LINK || "https://g.page/r/CbPPnDLqTttWEAE/review").trim();
const EVENING_CUTOFF_HOUR = 19; // jobs ending at 7 PM or later wait for the morning

// ---------- time helpers (Chicago)
const parts = (d) => Object.fromEntries(new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
}).formatToParts(d).map((p) => [p.type, p.value]));
const ymd = (d) => { const p = parts(d); return `${p.year}-${p.month}-${p.day}`; };
const minuteOfDay = (d) => { const p = parts(d); return Number(p.hour) * 60 + Number(p.minute); };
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

// ---------- wording (owner-approved, Dec 1, 2026 evening). Evening texts say "today", morning texts "yesterday".
export function buildThankYou(kind, ev, mode = "evening") {
  const name = firstNameOf(ev);
  const hi = name ? `Hi ${name}, it's Ben from Kazzy & Ko Hauling.` : "Hi, it's Ben from Kazzy & Ko Hauling.";
  const when = mode === "morning" ? "yesterday" : "today";
  if (kind === "THANKS") return `${hi} Thanks for choosing us ${when}, and thank you so much for the Google review! It really helps a small business like ours. If you ever need us again or know someone who does, we're just a text away. 🙏`;
  return `${hi} Thanks for choosing us ${when}! If you haven't had a chance yet, a quick Google review would mean a lot: ${REVIEW_LINK} If you already left one, thank you so much, we really appreciate it! 🙏`;
}

// The marker line the check task writes: "Thank-you: ASK" / "Thank-you: THANKS" (others are ignored)
export function markerOf(ev) {
  const m = String(ev.description || "").match(/^\s*Thank-you:\s*(ASK|THANKS)\b/im);
  return m ? m[1].toUpperCase() : null;
}

// Which window are we in? evening = today's jobs; morning = yesterday's jobs
export function windowAt(now) {
  const m = minuteOfDay(now);
  if (m >= 19 * 60 && m < 22 * 60) return { mode: "evening", date: ymd(now) };
  if (m >= 6 * 60 + 45 && m < 12 * 60) return { mode: "morning", date: addDays(ymd(now), -1) };
  return null;
}

// Pick the texts to send (pure, so it can be tested without Google)
export function pickThankYous(mode, events, date) {
  const out = [];
  for (const ev of events) {
    if (ev.status === "cancelled" || !ev.start?.dateTime || !ev.end?.dateTime) continue;
    if (LAKE_COLORS.has(String(ev.colorId || "")) || SKIP_TITLE.test(ev.summary || "")) continue;
    if (ymd(new Date(ev.start.dateTime)) !== date) continue;
    const kind = markerOf(ev), phone = phoneOf(ev);
    if (!kind || !phone) continue;
    const end = new Date(ev.end.dateTime);
    // The evening run only thanks jobs that ended before 7 PM; later ones wait for the morning
    if (mode === "evening" && (ymd(end) !== date || minuteOfDay(end) >= EVENING_CUTOFF_HOUR * 60)) continue;
    out.push({ id: ev.id, to: phone.e164, kind, body: buildThankYou(kind, ev, mode) });
  }
  return out;
}

// ---------- Google Calendar (same service account as the booking form and reminders)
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

// ---------- KKLEAD ping (same Gmail settings as the other auto-texts)
async function sendPing(text) {
  const pass = process.env.GMAIL_APP_PASSWORD, toAddr = process.env.PING_TO;
  if (!pass || !toAddr) { console.log("Ping skipped: GMAIL_APP_PASSWORD or PING_TO not set"); return; }
  const user = process.env.GMAIL_USER || "kazzykohauling@gmail.com";
  const mail = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass } });
  await mail.sendMail({ from: user, to: toAddr, subject: "KKLEAD", text: `KKLEAD ${text}`.slice(0, 150) });
}

export default async () => {
  const win = windowAt(new Date());
  if (!win) return new Response("not thank-you time");
  const picks = pickThankYous(win.mode, await eventsOn(win.date), win.date);
  const sent = getStore({ name: "thank-you-texts", consistency: "strong" });
  const queue = getStore({ name: "customer-texts", consistency: "strong" });
  let queued = 0;
  for (const p of picks) {
    const key = `thanks_${p.id}`;
    if (await sent.get(key)) continue;
    await queue.setJSON(`${Date.now()}_${p.to}`, { to: p.to, body: p.body, created: new Date().toISOString() });
    await sent.set(key, JSON.stringify({ at: new Date().toISOString(), kind: p.kind }));
    queued++;
    console.log(`Queued thank-you (${p.kind}) for number ending ${p.to.slice(-4)}`);
  }
  if (queued) {
    try { await sendPing(`${queued} thank-you text${queued > 1 ? "s" : ""} ready`); console.log("Ping sent"); }
    catch (e) { console.log("Ping failed:", e.message); }
  }
  return new Response(`${win.mode}: ${queued} queued of ${picks.length}`);
};

export const config = { schedule: "*/15 * * * *" };
