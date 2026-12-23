// Customer text templates + the shared "send" step (owner request, Dec 4, 2026).
// The owners edit the wording, turn single texts on/off, or pause every automatic text from the
// crew app (Office → Texts). Changes are saved in the "crew-settings" blob store and used right away:
// no deploy needed. If nothing is saved, the defaults below (the owner-approved wording) are used.
//
// Placeholders: {first} (customer's first name; when unknown, " {first}" is dropped so "Hi {first}," becomes "Hi,"),
// {sender}, {when}, {day}, {arrival}, {time}, {window}, {eta}, {day_word}, {review_link}.
//
// Every text the website queues goes through queueOut(): it checks the pause/on-off settings, writes the text
// into the "customer-texts" queue the iPhone Shortcut reads, and records it in the "texts-log" store
// (status "queued", then "sent" when the Shortcut picks it up; "held" when paused or turned off).
import { getStore } from "@netlify/blobs";

export const TEMPLATES = {
  form_reply: {
    label: "Form request reply", when: "Right after someone sends the quote form without booking a time",
    vars: ["first"],
    text: "Hi {first}, this is Ben with Kazzy & Ko Hauling. Thanks for your request. We'll be in touch soon. If you have any questions in the meantime, just reply to this text.",
  },
  confirm_estimate: {
    label: "Estimate visit confirmed", when: "Right after an estimate visit is booked in the crew app (Estimate visit switched on)",
    vars: ["first", "when"],
    text: "Hi {first}, this is Ben with Kazzy & Ko Hauling. Your free estimate visit on {when} is confirmed. We'll take a quick look and provide a quote. Questions? Call or text this number.",
  },
  confirm_ahead: {
    label: "Booking confirmed (2+ days out)", when: "Right after a booking for 2 or more days out (website or crew app)",
    vars: ["first", "when"],
    text: "Hi {first}, this is Ben with Kazzy & Ko Hauling. Your booking for {when} is confirmed. You'll receive a reminder the day before, and a team member will reach out if we need more details. Questions? Call or text this number.",
  },
  confirm_tomorrow: {
    label: "Booking confirmed (tomorrow)", when: "Right after a booking for tomorrow",
    vars: ["first", "when"],
    text: "Hi {first}, this is Ben with Kazzy & Ko Hauling. Your booking for {when} is confirmed. You'll receive a reminder the morning of your appointment, and a team member will reach out if we need more details. Questions? Call or text this number.",
  },
  confirm_today: {
    label: "Booking confirmed (same day)", when: "Right after a booking for later today",
    vars: ["first", "when"],
    text: "Hi {first}, this is Ben with Kazzy & Ko Hauling. Your booking for {when} is confirmed. We'll text you when our crew is on the way, and a team member will reach out if we need more details. Questions? Call or text this number.",
  },
  remind_day_before: {
    label: "Day-before reminder", when: "8 AM the day before every job (not estimates or \"no text\" jobs)",
    vars: ["first", "day", "arrival"],
    text: "Hi {first}, this is Ben with Kazzy & Ko Hauling. Reminder: we're scheduled for tomorrow, {day}, with {arrival}. Reply here if you need to reschedule.",
  },
  remind_morning_first: {
    label: "Morning-of reminder (first job of the day)", when: "7 AM on the job day, for the day's first job (set arrival time)",
    vars: ["first", "time"],
    text: "Good morning {first}, this is the Kazzy & Ko Hauling team. We're preparing to dispatch, and your crew is scheduled to arrive at {time} today. Reply here if anything has changed.",
  },
  remind_morning: {
    label: "Morning-of reminder (later jobs)", when: "7 AM on the job day, for every later job",
    vars: ["first", "window"],
    text: "Good morning {first}, this is the Kazzy & Ko Hauling team. We're preparing to dispatch and have you scheduled today with an arrival window of {window}. Your crew will text you when they're en route with an exact ETA. Reply here if anything has changed.",
  },
  omw: {
    label: "On my way", when: "When you tap On my way in the Jobs tab",
    vars: ["first", "sender", "eta", "track"],
    text: "Hi {first}, this is {sender} with Kazzy & Ko Hauling. Our crew is on the way and should arrive {eta}. {track} See you soon!",
  },
  thanks_ask: {
    label: "Thank-you + review request", when: "7–10 PM after the job (or next morning), when no Google review was found",
    vars: ["first", "day_word", "review_link"],
    text: "Hi {first}, it's Ben from Kazzy & Ko Hauling. Thanks for choosing us {day_word}! If you haven't had a chance yet, a quick Google review would mean a lot: {review_link} If you already left one, thank you so much, we really appreciate it! 🙏",
  },
  thanks_review: {
    label: "Thank-you for your review", when: "7–10 PM after the job (or next morning), when they already left a 4–5 star review",
    vars: ["first", "day_word"],
    text: "Hi {first}, it's Ben from Kazzy & Ko Hauling. Thanks for choosing us {day_word}, and thank you so much for the Google review! It really helps a small business like ours. If you ever need us again or know someone who does, we're just a text away. 🙏",
  },
  thanks_repeat: {
    label: "Thank-you for coming back (repeat customer)", when: "7–10 PM after the job (or next morning), when the calendar shows an earlier job with the same phone number",
    vars: ["first", "day_word"],
    text: "Hi {first}, it's Ben from Kazzy & Ko Hauling. Thanks for choosing us again {day_word}! We truly appreciate your repeat business and the trust you keep placing in us. If you ever need us again, we're just one call or text away.",
  },
};
export const VAR_HELP = {
  first: "customer's first name", sender: "Ben or Jordan (who tapped it)", when: "booked day and arrival window",
  day: "job day, e.g. Friday, Dec 5", arrival: "\"an arrival window of 9–10 AM\" or \"an arrival time of 8 AM\"",
  time: "arrival time, e.g. 8 AM", window: "arrival window, e.g. 9–10 AM", eta: "\"in approximately 15 minutes\"",
  track: "live map link (left out when the truck's GPS isn't connected)",
  day_word: "\"today\" or \"yesterday\"", review_link: "your Google review link",
};

const SETTINGS_KEY = "texts";
const store = (name, strong) => getStore(strong ? { name, consistency: "strong" } : name);

// { paused, off: {key: true}, custom: {key: text}, history: {key: [{text, at, by}]} }
export async function loadSettings(strong = true) {
  try { return (await store("crew-settings", strong).get(SETTINGS_KEY, { type: "json" })) || {}; }
  catch (e) { console.log("Text settings unavailable, using defaults:", e.message); return {}; }
}
export async function saveSettings(s) { await store("crew-settings", true).setJSON(SETTINGS_KEY, s); }

export function templateText(key, s = {}) {
  return (s.custom && s.custom[key]) || TEMPLATES[key].text;
}
export function fill(text, vars = {}) {
  let out = String(text);
  if (!vars.first) out = out.replace(/ ?\{first\}/g, "");
  out = out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : ""));
  return out.replace(/[ \t]{2,}/g, " ").replace(/ ([,.!?])/g, "$1").trim();
}
export function compose(key, vars, s = {}) { return fill(templateText(key, s), vars); }

// Unknown placeholders in a template (shown as a warning in the app before saving)
export function unknownVars(text) {
  return [...new Set((String(text).match(/\{(\w+)\}/g) || []).map((m) => m.slice(1, -1)).filter((k) => !VAR_HELP[k]))];
}

// Queue a text (or hold it if paused / turned off). Returns "queued" or "held".
export async function queueOut({ to, body, kind, name = "", strong = true, settings }) {
  const s = settings || (await loadSettings(strong));
  const key = `${Date.now()}_${to}`;
  const held = s.paused ? "all texts paused" : s.off && s.off[kind] ? "this text is turned off" : "";
  const rec = { to, body, kind, name: String(name || "").slice(0, 60), created: new Date().toISOString(), status: held ? "held" : "queued", ...(held ? { why: held } : {}) };
  if (!held) await store("customer-texts", strong).setJSON(key, { to, body, created: rec.created, kind });
  try { await store("texts-log", strong).setJSON(key, rec); } catch (e) { console.log("Text log failed:", e.message); }
  return held ? "held" : "queued";
}
