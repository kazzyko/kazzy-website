// Crew app → Office: the Texts page and the Automations & documents page (owner request, Dec 4, 2026).
// Routes (all behind the crew PIN cookie, handled by netlify/functions/crew.mjs):
//   GET  /api/crew/office                 -> home summary + automations + documents
//   GET  /api/crew/texts/state            -> templates (saved + default wording), on/off, pause
//   POST /api/crew/texts/template {key, text|null, by}  -> save new wording (null = back to the original)
//   POST /api/crew/texts/toggle   {key, off}            -> turn one automatic text on/off
//   POST /api/crew/texts/pause    {paused}              -> pause / resume every automatic text
//   GET  /api/crew/texts/upcoming         -> reminders + thank-yous due in the next 2 days
//   POST /api/crew/texts/skip     {store, key, skip}    -> skip (or un-skip) one upcoming text
//   GET  /api/crew/texts/log?q=&limit=    -> texts sent / held, newest first
import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { SEED } from "./leads-seed.mjs";
import { TEMPLATES, VAR_HELP, loadSettings, saveSettings, templateText, unknownVars } from "./texts.mjs";
import { pickReminders } from "../functions/job-reminders.mjs";
import { pickThankYous, pastJobs } from "../functions/thank-you-texts.mjs";

const TZ = "America/Chicago";
const strong = (name) => getStore({ name, consistency: "strong" });
const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const minuteNow = () => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value])); return Number(p.hour) * 60 + Number(p.minute); };
const addDays = (date, n) => { const t = new Date(`${date}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const SKIP_STORES = new Set(["job-reminders", "thank-you-texts"]);

// ---------- Automations (Claude scheduled tasks + the website's own timers) and documents
// Kept here (not in crew.html) so it is only served to logged-in phones. Update when tasks or docs change.
export const AUTOMATIONS = [
  { group: "Runs on the website", name: "Booking confirmations", when: "Right after every booking", what: "Texts the customer that the booking is confirmed (website and crew app).", edit: "Texts page" },
  { group: "Runs on the website", name: "Job reminders", when: "8 AM day before · 7 AM day of", what: "Day-before reminder for every job, then a morning-of heads-up with the arrival time or window.", edit: "Texts page" },
  { group: "Runs on the website", name: "Thank-you texts", when: "7–10 PM, or next morning", what: "Sends the review request, review thank-you, or repeat-customer thank-you for jobs the 6:30 PM check marked ASK / THANKS (repeat customers are spotted from earlier calendar jobs with the same phone).", edit: "Texts page" },
  { group: "Runs on the website", name: "Form request reply", when: "Right after a quote form", what: "\"Thanks for your request, we'll be in touch.\" Also adds the lead to Callbacks.", edit: "Texts page" },
  { group: "Claude scheduled tasks", name: "Lead tracker nightly sync", when: "Daily 10:17 PM", what: "Fills the Lead Tracker from form emails, QuickBooks, the calendar and LSA calls. Mondays: Meta upload tab.", link: "https://claude.ai/artifact/LHZs7FrwSc96VuwvdG6sn8", linkText: "Open Lead Tracker" },
  { group: "Claude scheduled tasks", name: "Thank-you check", when: "Daily 6:21 AM and 6:32 PM", what: "Checks QuickBooks (was the job done?) and Google review emails, then marks each job ASK, THANKS, HOLD or SKIP." },
  { group: "Claude scheduled tasks", name: "Daily leads + outreach emails", when: "Daily 6:47 AM", what: "Finds property managers, realtors, senior living and more in the 4 counties, emails up to 10 and logs them." },
  { group: "Claude scheduled tasks", name: "Reply to outreach responses", when: "Hourly, 6 AM–9 PM", what: "Answers replies to the outreach emails, sends the insurance certificate, flags hot leads to you." },
  { group: "Claude scheduled tasks", name: "Weekly market brief", when: "Mondays 7:23 AM", what: "Competitor Meta ads, Google rankings, pricing and SEO actions, saved as a Market Brief doc." },
  { group: "Claude scheduled tasks", name: "Google Ads map-click check", when: "Once, Dec 15", what: "Checks whether map/location ad clicks (after linking the Business Profile) turned into jobs." },
  { group: "Paused", name: "Homeowner leads (Craigslist, Reddit, estate sales)", when: "Paused", what: "Finds public posts from people who need junk hauled. Ask Claude to turn it back on." },
  { group: "Paused", name: "Search Console indexing", when: "Paused", what: "Asked Google to index the website pages. Ask Claude to turn it back on if new pages are added." },
];
export const DOCS = [
  { group: "Reports", title: "Lead Source Report & Tracking Guide", url: "https://claude.ai/artifact/9hcJvHX27vbQHXHHkb26fP", note: "Where every lead came from and how to read each source" },
  { group: "Reports", title: "Lead Tracker", url: "https://claude.ai/artifact/LHZs7FrwSc96VuwvdG6sn8", note: "Every lead and job since Nov 24, updated nightly", kind: "sheet" },
  { group: "Reports", title: "Map Pack Audit", url: "https://claude.ai/artifact/1tTMPy9vgXFWMmZJNeDp5L", note: "How to rank in the Google Maps results" },
  { group: "Reports", title: "Growth Strategy and Digital Audit", url: "https://claude.ai/artifact/HVUWGfsgzLntPMQPmtfUXL" },
  { group: "Reports", title: "Tracking & Analytics Cheat Sheet", url: "https://claude.ai/artifact/LuKvezBYJkSXgt3sFZ3aBB" },
  { group: "Reports", title: "Lead Tracking Setup (Nov 24)", url: "https://claude.ai/artifact/EmZBxdoUHfMHdmXyT1VH1d" },
  { group: "Reports", title: "Meta Ads & Tracking Blueprint", url: "https://claude.ai/artifact/3kNfEsTW2c4URUfEtV92Nu" },
  { group: "Money", title: "Overhead & Break-Even", url: "https://claude.ai/artifact/KsGukMbgMCaW93bxnP3drw", kind: "sheet" },
  { group: "Money", title: "Weekly Profit Split: Nov 2 – Nov 8", url: "https://claude.ai/artifact/VTFBoLfsNWGv725BdYmFvY" },
  { group: "Money", title: "Profit Split Report: Sep 22 – Nov 1", url: "https://claude.ai/artifact/PJhisf8Ud3udXkVNkkFWzt" },
  { group: "Marketing", title: "Google Business Profile service descriptions", url: "https://claude.ai/artifact/FMMmoosMcy9YpmnNbjoATB" },
  { group: "Marketing", title: "Off-Site SEO Copy Pack", url: "https://claude.ai/artifact/BRpyB6yjkWwHBiScZHTpbW" },
  { group: "Marketing", title: "Partner Tri-Fold Brochure", url: "https://claude.ai/artifact/JDSReCKE1vm5n2p9TegqUR", kind: "design" },
  { group: "Marketing", title: "Referral Partner Outreach List", url: "https://claude.ai/artifact/YQwUe2C6prq1z7dbvodnj6", kind: "sheet" },
  { group: "Marketing", title: "Badge Logo", url: "https://claude.ai/artifact/XKUTExzAhiwHbShjtuBHvd", kind: "design" },
  { group: "Customers & jobs", title: "Estimate – Katrina – 3629 N 19th St", url: "https://claude.ai/artifact/Lxe8sGdeqGinZTVGTKP7u6" },
  { group: "Customers & jobs", title: "Customer Contact Lists – QuickBooks & Calendar", url: "https://claude.ai/artifact/Xwsm6W62MM7EVk8NF5Wjih", kind: "sheet" },
  { group: "Customers & jobs", title: "QuickBooks Receipt Mockup", url: "https://claude.ai/artifact/HqvKLcMapehB6ZozScnmHG", kind: "design" },
  { group: "Shop", title: "Shop Walkthrough Checklist", url: "https://claude.ai/artifact/U6NJUJx4CsqsNgPArXkRzL", kind: "sheet" },
  { group: "App & website", title: "Phone Booking Tool – design", url: "https://claude.ai/artifact/PX8GK5UgSaiqP8RFSzguHW", kind: "design" },
  { group: "Market briefs", title: "Weekly market briefs (folder)", note: "A new brief is added every Monday. Open Claude → Artifacts → Market Research." },
];

// ---------- templates
export async function textsState() {
  const s = await loadSettings();
  return {
    paused: !!s.paused, varHelp: VAR_HELP,
    templates: Object.entries(TEMPLATES).map(([key, t]) => ({
      key, label: t.label, when: t.when, vars: t.vars, original: t.text, text: templateText(key, s),
      custom: !!(s.custom && s.custom[key]), off: !!(s.off && s.off[key]),
      history: ((s.history && s.history[key]) || []).slice(0, 5),
    })),
  };
}
export async function saveTemplate(b) {
  const key = String(b.key || "");
  if (!TEMPLATES[key]) return { status: 400, body: { error: "Unknown text." } };
  const s = await loadSettings();
  s.custom = s.custom || {}; s.history = s.history || {};
  const before = templateText(key, s);
  if (b.text == null) delete s.custom[key];
  else {
    const text = String(b.text).replace(/\r/g, "").trim();
    if (text.length < 10) return { status: 400, body: { error: "That text is too short." } };
    if (text.length > 600) return { status: 400, body: { error: "Keep it under 600 characters (about 4 text messages)." } };
    const bad = unknownVars(text);
    if (bad.length) return { status: 400, body: { error: `Unknown placeholder: {${bad.join("}, {")}}. Use only the ones listed under the box.` } };
    if (text === TEMPLATES[key].text) delete s.custom[key]; else s.custom[key] = text;
  }
  if (before !== templateText(key, s)) {
    s.history[key] = [{ text: before, at: new Date().toISOString(), by: String(b.by || "").slice(0, 20) }, ...(s.history[key] || [])].slice(0, 10);
  }
  await saveSettings(s);
  return { status: 200, body: await textsState() };
}
export async function toggleTemplate(b) {
  const key = String(b.key || "");
  if (!TEMPLATES[key]) return { status: 400, body: { error: "Unknown text." } };
  const s = await loadSettings(); s.off = s.off || {};
  if (b.off) s.off[key] = true; else delete s.off[key];
  await saveSettings(s);
  return { status: 200, body: await textsState() };
}
export async function setPaused(b) {
  const s = await loadSettings(); s.paused = !!b.paused;
  await saveSettings(s);
  return { status: 200, body: await textsState() };
}

// ---------- upcoming automatic texts (next 2 days)
const runLabel = (date, hhmm, today) => {
  const d = date === today ? "Today" : date === addDays(today, 1) ? "Tomorrow" : new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(new Date(`${date}T12:00:00Z`));
  return `${d} ${hhmm}`;
};
const last4 = (to) => String(to || "").slice(-4);
export async function upcoming(events) {
  const s = await loadSettings();
  const today = ymd(new Date()), now = minuteNow();
  const byDate = {};
  for (const ev of events) { const d = ev.start?.dateTime ? ymd(new Date(ev.start.dateTime)) : null; if (d) (byDate[d] = byDate[d] || []).push(ev); }
  const evs = (d) => byDate[d] || [];
  const sentR = strong("job-reminders"), sentT = strong("thank-you-texts");
  const out = [];
  const add = async (store, key, item) => {
    const v = await store.get(key);
    if (v && !String(v).startsWith("skipped")) return; // already sent
    out.push({ ...item, store: store === sentR ? "job-reminders" : "thank-you-texts", skipKey: key, skipped: !!(v && String(v).startsWith("skipped")) });
  };
  // Day-before reminders (8 AM): today's run covers tomorrow, tomorrow's run covers the day after
  const dayBefore = [[today, addDays(today, 1)], [addDays(today, 1), addDays(today, 2)]];
  for (const [runDate, jobDate] of dayBefore) {
    if (runDate === today && now >= 9 * 60) continue; // today's 8 AM run is over
    const runAt = new Date(`${runDate}T14:00:00Z`); // ~8 AM Chicago, for the "booked in the last 6 hours" rule
    for (const p of pickReminders("evening", evs(jobDate), jobDate, runAt, s))
      await add(sentR, `${jobDate}_evening_${p.id}`, { kind: p.kind, label: TEMPLATES[p.kind].label, at: runLabel(runDate, "8 AM", today), sortAt: `${runDate} 08:00`, name: p.name, last4: last4(p.to), body: p.body });
  }
  // Morning-of (7 AM)
  for (const jobDate of [today, addDays(today, 1)]) {
    if (jobDate === today && now >= 8 * 60) continue;
    for (const p of pickReminders("morning", evs(jobDate), jobDate, new Date(), s))
      await add(sentR, `${jobDate}_morning_${p.id}`, { kind: p.kind, label: TEMPLATES[p.kind].label, at: runLabel(jobDate, "7 AM", today), sortAt: `${jobDate} 07:00`, name: p.name, last4: last4(p.to), body: p.body });
  }
  // Thank-yous: tonight (today's jobs ending before 7 PM), tomorrow morning (the rest), this morning (yesterday's)
  const ty = [];
  if (now < 22 * 60) ty.push(["evening", today, runLabel(today, "7 PM", today), `${today} 19:00`]);
  if (now < 12 * 60) ty.push(["morning", addDays(today, -1), runLabel(today, "6:45 AM", today), `${today} 06:45`]);
  ty.push(["morning", today, runLabel(addDays(today, 1), "6:45 AM", today), `${addDays(today, 1)} 06:45`]);
  const seen = new Set();
  const history = ty.length ? await pastJobs(ty.map((x) => x[1]).sort()[0]) : []; // earlier jobs, to spot repeat customers
  for (const [mode, date, at, sortAt] of ty)
    for (const p of pickThankYous(mode, evs(date), date, s, history)) {
      if (seen.has(p.id)) continue; seen.add(p.id);
      await add(sentT, `thanks_${p.id}`, { kind: p.key, label: TEMPLATES[p.key].label, at, sortAt, name: p.name, last4: last4(p.to), body: p.body });
    }
  out.sort((a, b) => a.sortAt.localeCompare(b.sortAt));
  return { paused: !!s.paused, off: s.off || {}, items: out };
}
export async function skipText(b) {
  const store = String(b.store || ""), key = String(b.key || "").slice(0, 300);
  if (!SKIP_STORES.has(store) || !key) return { status: 400, body: { error: "Can't skip that." } };
  const st = strong(store);
  if (b.skip) await st.set(key, `skipped ${new Date().toISOString()} ${String(b.by || "").slice(0, 20)}`);
  else { const v = await st.get(key); if (v && String(v).startsWith("skipped")) await st.delete(key); }
  return { status: 200, body: { ok: true } };
}

// ---------- log
export async function textLog(q = "", limit = 30) {
  const store = strong("texts-log");
  const { blobs } = await store.list();
  const keys = blobs.map((b) => b.key).sort().reverse();
  const needle = String(q || "").toLowerCase().replace(/[^\w ]/g, "").trim();
  const out = [];
  for (const k of keys.slice(0, needle ? 500 : limit)) {
    const r = await store.get(k, { type: "json" });
    if (!r) continue;
    if (needle && !`${r.name} ${r.to} ${r.body} ${r.kind}`.toLowerCase().includes(needle)) continue;
    out.push({ id: k, at: r.sentAt || r.created, created: r.created, status: r.status, why: r.why || "", kind: r.kind, label: TEMPLATES[r.kind]?.label || r.kind || "Text", name: r.name, last4: last4(r.to), body: r.body });
    if (out.length >= limit) break;
  }
  return { total: keys.length, items: out };
}

// ---------- Lead Tracker (owner request, Dec 7, 2026): every website form, phone booking and LSA call
//   GET   /api/crew/lead-tracker                       -> all leads, newest first
//   POST  /api/crew/lead-tracker  {channel, full_name, phone, service_type, estimated_price, lead_source, heard_about, notes, status}
//   PATCH /api/crew/lead-tracker  {id, status?, actual_revenue?}
// Stores: "leads-history" (website forms, written by submission-created.mjs, plus leads logged here)
// and "crew-bookings" (phone bookings from /api/crew/book).
export const LEAD_STATUSES = ["New", "Contacted", "Booked", "Completed", "Lost"];
const LEAD_CHANNELS = ["Google LSA", "Phone Call"];
const cut = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const phone10 = (v) => { let d = String(v || "").replace(/\D/g, ""); if (d.length === 11 && d[0] === "1") d = d.slice(1); return d.length === 10 ? d : ""; };
async function readAll(name) {
  const st = strong(name), { blobs } = await st.list();
  const rows = await Promise.all(blobs.map(async (b) => { const r = await st.get(b.key, { type: "json" }).catch(() => null); return r && { ...r, id: b.key, store: name }; }));
  return rows.filter(Boolean);
}
const newestFirst = (a, b) => String(b.created).localeCompare(String(a.created));
// History from before the tracker went live (leads-seed.mjs, decrypted with LEADS_SEED_KEY). A history lead that gets
// edited is copied into leads-history under the same id, and that copy wins from then on.
function seedLeads() {
  const k = process.env.LEADS_SEED_KEY;
  if (!k) return [];
  try {
    const dc = crypto.createDecipheriv("aes-256-gcm", Buffer.from(k, "base64"), Buffer.from(SEED.iv, "base64"));
    dc.setAuthTag(Buffer.from(SEED.tag, "base64"));
    return JSON.parse(Buffer.concat([dc.update(Buffer.from(SEED.data, "base64")), dc.final()]).toString());
  } catch (e) { console.log("Lead history unreadable:", e.message); return []; }
}

export async function leadTracker() {
  const [leads, phone] = await Promise.all([readAll("leads-history"), readAll("crew-bookings")]);
  const have = new Set(leads.map((l) => l.id));
  for (const h of seedLeads()) if (!have.has(h.id)) leads.push({ ...h, store: "leads-history" });
  const day = (iso) => ymd(new Date(iso));
  // Website double submits: same phone, same day → keep one (the one edited by hand, else booked, else newest)
  const rank = (l) => (l.updated ? 2 : 0) + (l.status === "Booked" ? 1 : 0);
  const seen = new Map(), out = [];
  for (const l of leads.sort(newestFirst)) {
    if (l.channel !== "Website Form" || !l.phone) { out.push(l); continue; }
    const k = `${l.phone}|${day(l.created)}`, prev = seen.get(k);
    if (!prev) { seen.set(k, l); out.push(l); }
    else if (rank(l) > rank(prev)) { out[out.indexOf(prev)] = l; seen.set(k, l); }
  }
  // Phone bookings: a lead with the same phone from the 14 days before is the same customer → mark it booked
  const phoneSeen = new Set();
  for (const p of phone.sort(newestFirst)) {
    const t = Date.parse(p.created);
    const match = out.filter((l) => l.store === "leads-history" && l.phone && l.phone === p.phone && Date.parse(l.created) <= t && t - Date.parse(l.created) < 14 * 864e5).sort(newestFirst)[0];
    if (match) {
      match.phone_booking = p.booking_status;
      if (!match.updated && (match.status === "New" || match.status === "Contacted")) match.status = "Booked";
      continue;
    }
    const k = `${p.phone}|${day(p.created)}`;
    if (phoneSeen.has(k)) continue;
    phoneSeen.add(k); out.push(p);
  }
  return { statuses: LEAD_STATUSES, leads: out.sort(newestFirst) };
}

export async function logLead(b, by = "") {
  const channel = LEAD_CHANNELS.includes(b.channel) ? b.channel : "Google LSA";
  const phone = phone10(b.phone), full_name = cut(b.full_name, 80);
  if (!phone && full_name.length < 2) return { status: 400, body: { error: "Add a name or a 10-digit phone number." } };
  const now = new Date().toISOString(), id = `${Date.now()}_${phone || "manual"}`;
  const rec = {
    created: now, channel, full_name, phone, service_type: cut(b.service_type, 60), estimated_price: cut(b.estimated_price, 40),
    lead_source: cut(b.lead_source, 80) || channel, heard_about: cut(b.heard_about, 60), notes: cut(b.notes, 500),
    status: LEAD_STATUSES.includes(b.status) ? b.status : "New", logged_by: cut(by || b.by, 20),
  };
  await strong("leads-history").setJSON(id, rec);
  return { status: 200, body: { ok: true, lead: { ...rec, id, store: "leads-history" } } };
}

export async function updateLead(b, by = "") {
  const id = cut(b.id, 120);
  for (const name of ["leads-history", "crew-bookings"]) {
    const st = strong(name);
    let rec = await st.get(id, { type: "json" });
    if (!rec && name === "leads-history") { const h = seedLeads().find((x) => x.id === id); if (h) { rec = { ...h }; delete rec.id; } }
    if (!rec) continue;
    if (b.status != null) {
      if (!LEAD_STATUSES.includes(b.status)) return { status: 400, body: { error: "Unknown status." } };
      rec.status = b.status;
    }
    if (b.actual_revenue != null) {
      const s = String(b.actual_revenue).replace(/[$,\s]/g, "");
      if (s === "") delete rec.actual_revenue;
      else if (!(Number(s) >= 0 && Number(s) < 1e6)) return { status: 400, body: { error: "Revenue should be a dollar amount." } };
      else rec.actual_revenue = Math.round(Number(s) * 100) / 100;
    }
    rec.updated = new Date().toISOString(); rec.updated_by = cut(by || b.by, 20);
    await st.setJSON(id, rec);
    return { status: 200, body: { ok: true, lead: { ...rec, id, store: name } } };
  }
  return { status: 404, body: { error: "Couldn't find that lead." } };
}
