// Online booking backed by Google Calendar.
//   GET  /api/booking?date=YYYY-MM-DD  -> which time slots are open that day
//   POST /api/booking                  -> books a slot and adds it to the calendar
//
// Netlify environment variables:
//   GOOGLE_SERVICE_ACCOUNT  the whole JSON key file of a Google service account
//   GOOGLE_CALENDAR_ID      the calendar to book into (usually your Gmail address)
// The calendar has to be shared with the service account's email address
// with the "Make changes to events" permission.

import crypto from "node:crypto";

export const TZ = "America/Chicago";
const SHORT_SLOTS = [["06:00", "08:00"], ["08:00", "10:00"], ["10:00", "12:00"], ["12:00", "14:00"], ["14:00", "16:00"], ["16:00", "18:00"]];
const LONG_SLOTS = [["06:00", "12:00"], ["12:00", "18:00"]];
const LONG_SERVICES = new Set(["Light Demolition", "Property Cleanout"]);
const DAYS_AHEAD = 30;
const NOTICE_MINUTES = 120;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

// ---------- time helpers (all slots are Chicago local time)
function offset(date) {
  // offset for that calendar day, checked at midday so DST changeovers at 2 AM don't matter
  const name = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" })
    .formatToParts(new Date(`${date}T18:00:00Z`)).find((p) => p.type === "timeZoneName").value;
  const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  return m ? `${m[1]}${m[2].padStart(2, "0")}:${m[3] || "00"}` : "-06:00";
}
export const at = (date, hhmm) => `${date}T${hhmm}:00${offset(date)}`;
export const todayChicago = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());

function hourLabel(hhmm) {
  const h = parseInt(hhmm, 10);
  return { n: h % 12 || 12, ap: h < 12 ? "AM" : "PM" };
}
function slotLabel([s, e]) {
  const a = hourLabel(s), b = hourLabel(e);
  return a.ap === b.ap ? `${a.n}–${b.n} ${b.ap}` : `${a.n} ${a.ap}–${b.n} ${b.ap}`;
}
export function dayLabel(date) {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" })
    .format(new Date(`${date}T12:00:00Z`));
}
function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return false;
  const day = Date.parse(`${date}T00:00:00Z`), today = Date.parse(`${todayChicago()}T00:00:00Z`);
  return day >= today && day <= today + DAYS_AHEAD * 86400000;
}

// ---------- Google auth (service account, signed JWT)
export function account() {
  // Returns the service account, or a plain-English setup problem (no secrets are ever shown)
  const raw = (process.env.GOOGLE_SERVICE_ACCOUNT || "").trim();
  if (!raw) return { problem: "Setup: GOOGLE_SERVICE_ACCOUNT is missing or empty for this deploy." };
  if (!(process.env.GOOGLE_CALENDAR_ID || "").trim()) return { problem: "Setup: GOOGLE_CALENDAR_ID is missing or empty for this deploy." };
  let a;
  try { a = JSON.parse(raw); } catch {
    return { problem: `Setup: GOOGLE_SERVICE_ACCOUNT isn't the complete JSON file (it starts with "${raw.slice(0, 1)}" and is ${raw.length} characters long; the full file starts with "{" and is about 2,300 characters).` };
  }
  if (!a.client_email || !a.private_key) return { problem: "Setup: GOOGLE_SERVICE_ACCOUNT is JSON but is missing client_email or private_key. Paste the whole downloaded key file." };
  return { email: a.client_email, key: a.private_key.replace(/\\n/g, "\n") };
}
export async function token(acct) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: acct.email, scope: "https://www.googleapis.com/auth/calendar",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  })}`;
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(acct.key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`auth ${res.status}`);
  return (await res.json()).access_token;
}

async function busyTimes(tok, date) {
  const cal = process.env.GOOGLE_CALENDAR_ID;
  const res = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ timeMin: at(date, "00:00"), timeMax: at(date, "23:59"), timeZone: TZ, items: [{ id: cal }] }),
  });
  if (!res.ok) throw new Error(`freebusy ${res.status}`);
  const c = (await res.json()).calendars?.[cal];
  if (!c || c.errors?.length) throw new Error("calendar not shared with the service account");
  return c.busy.map((b) => [Date.parse(b.start), Date.parse(b.end)]);
}

function openSlots(date, list, busy) {
  const now = Date.now();
  return list.map(([s, e]) => {
    const start = Date.parse(at(date, s)), end = Date.parse(at(date, e));
    const booked = busy.some(([bs, be]) => bs < end && be > start);
    const free = start - now >= NOTICE_MINUTES * 60000 && !booked;
    // Not booked, but starting too soon to book online: the page shows "Call now" for these
    const soon = !booked && !free && start > now;
    return { id: `${s}-${e}`, label: slotLabel([s, e]), available: free, soon };
  });
}


// ---------- v2 scheduling for the main site forms (owner decisions, Nov 30, 2026)
// Start times every 30 minutes from 8 AM; the job must end by 6 PM.
// Job length comes from the service and the estimate the customer picked (owners shorten or lengthen
// the calendar event afterwards to override). A 30-minute travel gap is kept between this job and its
// neighbors unless both are known to be in the same county. Aidan's landing pages still use the
// fixed 2-hour / 6-hour slots above (they call the API without v=2).
const DAY_START = "08:00", DAY_END = "18:00", STEP_MIN = 30, BUFFER_MIN = 30;
const V2_NOTICE_MINUTES = 60;      // owner: same-day times need "Call now" within the next hour...
const V2_NOTICE_FREE_MINUTES = 30; // ...or within 30 minutes when no job is booked in the hour before that time
const ZIP_COUNTY = {};
const addZips = (county, list) => list.forEach((z) => { ZIP_COUNTY[z] = county; });
addZips("Milwaukee", ["53110", "53129", "53130", "53132", "53154", "53172"]);
addZips("Waukesha", ["53005", "53007", "53008", "53017", "53018", "53029", "53045", "53046", "53051", "53052", "53056", "53058", "53064", "53066", "53069", "53072", "53089", "53103", "53118", "53119", "53122", "53127", "53146", "53149", "53150", "53151", "53153", "53183", "53186", "53187", "53188", "53189"]);
addZips("Ozaukee", ["53004", "53012", "53021", "53024", "53074", "53080", "53092", "53097"]);
addZips("Racine", ["53105", "53108", "53126", "53139", "53167", "53177", "53182", "53185"]);
const CITY_COUNTY = [
  [/\b(mequon|thiensville|cedarburg|grafton|port washington|saukville|fredonia|belgium)\b/i, "Ozaukee"],
  [/\b(racine|caledonia|mount pleasant|mt\.? pleasant|sturtevant|burlington|union grove|waterford|franksville|wind lake|rochester|kansasville)\b/i, "Racine"],
  [/\b(waukesha|brookfield|new berlin|muskego|pewaukee|menomonee falls|elm grove|oconomowoc|hartland|delafield|sussex|mukwonago|butler|lannon|big bend|dousman|wales|merton|nashotah|north prairie|eagle|genesee)\b/i, "Waukesha"],
  [/\b(milwaukee|wauwatosa|tosa|west allis|greenfield|cudahy|oak creek|franklin|greendale|hales corners|st\.? francis|south milwaukee|shorewood|whitefish bay|fox point|glendale|brown deer|bayside|river hills)\b/i, "Milwaukee"],
];
export function countyOfZip(zip) {
  const z = String(zip || "").trim().slice(0, 5);
  if (!/^\d{5}$/.test(z)) return null;
  if (ZIP_COUNTY[z]) return ZIP_COUNTY[z];
  if (/^532\d\d$/.test(z)) return "Milwaukee";
  if (/^534\d\d$/.test(z)) return "Racine";
  return null;
}
export function countyOfText(text) {
  const t = String(text || "");
  const zips = t.match(/\b53\d{3}\b/g) || [];
  for (const z of zips) { const c = countyOfZip(z); if (c) return c; }
  for (const [re, c] of CITY_COUNTY) if (re.test(t)) return c;
  const named = t.match(/\b(Milwaukee|Waukesha|Racine|Ozaukee) County\b/i);
  return named ? named[1][0].toUpperCase() + named[1].slice(1).toLowerCase() : null;
}
// Minutes the job blocks on the calendar (owner decisions, Dec 9, 2026; the crew app uses this same rule)
//   up to a 1/4 trailer ($250), which covers 1-2 bulky items, curbside or not: 30 min
//   over 1/4 up to 3/4 trailer ($550): 1 h; over 3/4 up to a full trailer ($700): 2 h; more than one load 6 h
//   light demolition 4 h; property cleanout 3 h (6 h if more than one load); size not picked 2 h
// Customers are shown an ARRIVAL window, not the whole block: 30 min for 30-minute jobs,
// otherwise 1 hour starting at the slot's start time, plus an estimated time on site.
export function jobMinutes(service, estimate, location) {
  const s = String(service || ""), e = String(estimate || ""), loc = String(location || "");
  const ydm = e.match(/about\s*([\d.]+)\s*cu/i), yards = ydm ? parseFloat(ydm[1]) : null;
  const pm = e.match(/\$\s*([\d,]+)/), price = pm ? Number(pm[1].replace(/,/g, "")) : null;
  // The price is the most reliable size signal (calculator items have different real sizes since Nov 30):
  // up to $195 = up to 2 bulky items; up to $250 = up to a 1/4 load; up to $700 = one trailer.
  const multiLoad = (price !== null && price > 700) || (price === null && yards !== null && yards > 14.01);
  if (s === "Light Demolition") return 240;
  if (s === "Property Cleanout") return multiLoad ? 360 : 180;
  if (price === null && yards === null) return 120;
  if (multiLoad) return 360;
  if (price !== null) return price <= 250 ? 30 : price <= 550 ? 60 : 120;
  return yards <= 3.51 ? 30 : yards <= 10.51 ? 60 : 120;
}
// Arrival window the customer is promised: 30 min for 30-minute jobs, otherwise 1 hour
export const arrivalMinutes = (minutes) => (minutes <= 30 ? minutes : 60);
export function onsiteText(minutes) {
  if (minutes <= 30) return "about 15–30 minutes";
  return minutes === 60 ? "about 1 hour" : `about ${minutes / 60} hours`;
}
export function bookingNote(minutes) {
  const arr = arrivalMinutes(minutes);
  return `Each time is your arrival window (${arr < 60 ? `${arr} minutes` : "1 hour"}). Estimated time on site: ${onsiteText(minutes)}.`;
}
export const hm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
export const minOf = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
function clockLabel(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return { n: `${h % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""}`, ap: h < 12 ? "AM" : "PM" };
}
export function windowText(startMin, endMin) {
  const a = clockLabel(startMin), b = clockLabel(endMin);
  return a.ap === b.ap ? `${a.n}–${b.n} ${b.ap}` : `${a.n} ${a.ap}–${b.n} ${b.ap}`;
}
const lengthText = (m) => (m < 60 ? `${m} minutes` : m === 60 ? "1 hour" : m % 60 ? `${m / 60} hours` : `${m / 60} hours`);

export const ESTIMATE_TITLE = /\bestim|\bsite visit\b/i;
export async function dayBlocks(tok, date) {
  const cal = process.env.GOOGLE_CALENDAR_ID;
  const next = new Date(`${date}T12:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
  const nd = next.toISOString().slice(0, 10);
  const q = new URLSearchParams({ timeMin: at(date, "00:00"), timeMax: at(nd, "00:00"), singleEvents: "true", maxResults: "100" });
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events?${q}`, { headers: { Authorization: `Bearer ${tok}` } });
  if (!res.ok) throw new Error(`freebusy ${res.status}`);
  const items = (await res.json()).items || [];
  // Each block keeps its calendar event (non-enumerable, never sent to the website) so the crew app can name who has a time
  const withEv = (b, ev) => Object.defineProperty(b, "ev", { value: ev, enumerable: false });
  return items.filter((ev) => ev.status !== "cancelled" && ev.transparency !== "transparent").map((ev) => {
    if (!ev.start?.dateTime) return withEv({ start: Date.parse(at(ev.start.date, "00:00")), end: Date.parse(at(ev.end.date, "00:00")), allDay: true, county: null }, ev);
    // Estimates (title says "estimate", even misspelled like "estimste", or "site visit") only block their first
    // 30 minutes, with no travel gap around them (owner decision, Dec 3, 2026)
    const start = Date.parse(ev.start.dateTime), estimate = ESTIMATE_TITLE.test(ev.summary || "");
    return withEv({ start, end: estimate ? Math.min(Date.parse(ev.end.dateTime), start + 30 * 60000) : Date.parse(ev.end.dateTime), allDay: false, estimate,
      county: countyOfText(`${ev.location || ""}\n${ev.description || ""}\n${ev.summary || ""}`) }, ev);
  });
}
export function fits(start, end, county, blocks) {
  for (const b of blocks) {
    const buf = b.allDay || b.estimate || (county && b.county && county === b.county) ? 0 : BUFFER_MIN * 60000;
    if (b.start < end + buf && b.end + buf > start) return false;
  }
  return true;
}
// opts.lastStart (crew app only): offer start times up to this time, even if the job runs past 6 PM
export function startTimes(date, minutes, county, blocks, now = Date.now(), opts = {}) {
  const out = [];
  const more = (s) => (opts.lastStart ? s <= minOf(opts.lastStart) : s + minutes <= minOf(DAY_END));
  for (let s = minOf(DAY_START); more(s); s += STEP_MIN) {
    const start = Date.parse(at(date, hm(s))), end = start + minutes * 60000;
    const ok = fits(start, end, county, blocks);
    const busyBefore = blocks.some((b) => b.start < start && b.end > start - 60 * 60000);
    const notice = busyBefore ? V2_NOTICE_MINUTES : V2_NOTICE_FREE_MINUTES;
    const free = ok && start - now >= notice * 60000;
    const soon = ok && !free && start > now;
    out.push({ id: hm(s), label: windowText(s, s + arrivalMinutes(minutes)), available: free, soon });
  }
  return out;
}

// ---------- handler
export default async (req) => {
  const acct = account();
  if (acct.problem) return json({ error: "Online booking isn't set up yet.", detail: acct.problem }, 503);

  try {
    if (req.method === "GET") {
      const sp = new URL(req.url).searchParams, date = sp.get("date");
      if (!validDate(date)) return json({ error: "Pick a date within the next 30 days." }, 400);
      if (sp.get("v") === "2") {
        const minutes = jobMinutes(sp.get("service"), sp.get("estimate"), sp.get("loc"));
        const county = countyOfZip(sp.get("zip")) || countyOfText(sp.get("county"));
        const blocks = await dayBlocks(await token(acct), date);
        return json({ date, day: dayLabel(date), minutes, length: lengthText(minutes), onsite: onsiteText(minutes), note: bookingNote(minutes), slots: startTimes(date, minutes, county, blocks) });
      }
      const busy = await busyTimes(await token(acct), date);
      return json({ date, day: dayLabel(date), short: openSlots(date, SHORT_SLOTS, busy), long: openSlots(date, LONG_SLOTS, busy) });
    }

    if (req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const clean = (v, max) => String(v || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
      const name = clean(b.name, 80), phone = clean(b.phone, 30), address = clean(b.address, 200);
      const service = clean(b.service, 80), date = clean(b.date, 10), slot = clean(b.slot, 11);
      if (b.hp) return json({ ok: true }); // bot
      if (name.length < 2 || phone.replace(/\D/g, "").length < 10 || address.length < 5)
        return json({ error: "Please fill in your name, phone number and service address." }, 400);
      if (!validDate(date)) return json({ error: "Pick a date within the next 30 days." }, 400);

      const zip = clean(b.zip, 10), county = countyOfZip(zip) || countyOfText(b.county);
      // Online booking only inside Milwaukee, Waukesha, Racine and Ozaukee Counties (owner, Dec 9, 2026).
      // The crew app books through /api/crew and is not limited.
      if (/^\d{5}/.test(zip) && !countyOfZip(zip))
        return json({ error: `Sorry, ZIP ${zip.slice(0, 5)} is outside our online booking area. Please call or text (414) 388-6289, or request a free estimate and we'll reach out.`, outOfArea: true }, 400);
      let pick, minutes = 0, tok = await token(acct);
      if (b.v === 2) {
        minutes = jobMinutes(service, b.estimate, b.location);
        if (!/^\d{2}:\d{2}$/.test(slot)) return json({ error: "Please choose one of the available times." }, 400);
        const open = startTimes(date, minutes, county, await dayBlocks(tok, date)).find((t) => t.id === slot);
        if (!open) return json({ error: "Please choose one of the available times." }, 400);
        if (!open.available) return json({ error: "Sorry, that time was just taken. Please pick another time.", taken: true }, 409);
        pick = [slot, hm(minOf(slot) + minutes)];
      } else {
        const list = LONG_SERVICES.has(service) ? LONG_SLOTS : SHORT_SLOTS;
        pick = list.find(([s, e]) => `${s}-${e}` === slot);
        if (!pick) return json({ error: "Please choose one of the available time slots." }, 400);
        const open = openSlots(date, [pick], await busyTimes(tok, date))[0];
        if (!open.available) return json({ error: "Sorry, that time was just taken. Please pick another slot.", taken: true }, 409);
      }

      const lines = [
        `Name: ${name}`, `Phone: ${phone}`, b.email && `Email: ${clean(b.email, 120)}`, `Address: ${address}`,
        zip && `ZIP: ${zip}`, county && `County: ${county}`,
        `Service: ${service || "Not specified"}`, b.location && `Items located: ${clean(b.location, 120)}`,
        b.estimate && `Website estimate: ${clean(b.estimate, 120)}`,
        b.v === 2 && `Customer told: arrival ${windowText(minOf(pick[0]), minOf(pick[0]) + arrivalMinutes(minutes))}, ${onsiteText(minutes)} on site`, "", clean(b.details, 1500), "", "Booked online at kazzykohauling.com",
      ].filter((l) => l !== false && l !== undefined && l !== null);
      const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(process.env.GOOGLE_CALENDAR_ID)}/events`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          summary: `${service || "Junk removal"} – ${name} – ${phone}`,
          location: zip && !address.includes(zip) ? `${address} ${zip}` : address,
          description: lines.join("\n"),
          start: { dateTime: at(date, pick[0]), timeZone: TZ },
          end: { dateTime: at(date, pick[1]), timeZone: TZ },
        }),
      });
      if (!res.ok) throw new Error(`insert ${res.status}`);
      if (b.v === 2) {
        const arr = windowText(minOf(pick[0]), minOf(pick[0]) + arrivalMinutes(minutes));
        return json({ ok: true, when: `${dayLabel(date)}, arrival ${arr} (${onsiteText(minutes)} on site)`, arrival: arr, onsite: onsiteText(minutes) });
      }
      return json({ ok: true, when: `${dayLabel(date)}, ${slotLabel(pick)}` });
    }
    return json({ error: "Method not allowed" }, 405);
  } catch (e) {
    console.error(e);
    const msg = String(e && e.message || e);
    const detail = msg.startsWith("auth") ? "Google rejected the service account key. Re-download the JSON key and paste the whole file."
      : msg.includes("not shared") ? "The calendar isn't shared with the service account email, or GOOGLE_CALENDAR_ID is wrong."
      : msg.startsWith("freebusy 403") || msg.startsWith("insert 403") ? "Permission denied. Share the calendar with the service account using \"Make changes to events\", and make sure the Google Calendar API is enabled."
      : msg;
    return json({ error: "Online booking is having trouble right now. Choose “Contact me to schedule” and we'll set up a time by phone.", detail }, 502);
  }
};

export const config = { path: "/api/booking" };
