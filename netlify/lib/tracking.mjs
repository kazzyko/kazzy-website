// Live map link in the On way text (owner request, Dec 23, 2026). The truck's spot comes from its Bouncie GPS.
//
// Privacy rules (owner: "make sure it never shows the next stop"):
//   - the link ends when the truck gets within about 500 ft of the job, 2 hours after it was sent, or as soon as
//     another On way text goes out, whichever comes first. Once ended it can't come back.
//   - nobody has to be watching for that: when a link is opened after a gap, the truck's route since the text went out
//     is checked first. If it already reached the job, or that can't be checked, no location is shown.
//   - the truck isn't shown until it is about 1/3 mile from where it started, so the last stop stays private too.
//   - Bouncie is only asked while someone has a working link open, and only the latest spot is kept.
//
// Netlify environment variables (Functions scope, marked secret): BOUNCIE_CLIENT_ID, BOUNCIE_CLIENT_SECRET from
// bouncie.dev. Redirect URI to register there: https://kazzykohauling.com/api/crew/bouncie/callback
// BOUNCIE_IMEI is only needed if a second tracker is ever added to the Bouncie account.

import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { lookup } from "./customers.mjs";
import { driveTime } from "./drive.mjs";

export const REDIRECT = "https://kazzykohauling.com/api/crew/bouncie/callback";
const AUTH = "https://auth.bouncie.com", API = "https://api.bouncie.dev/v1";
const HOURS2 = 2 * 3600e3, ARRIVE_M = 150, LEAVE_M = 500, GAP = 45e3, FRESH = 9e3, ETA_EVERY = 4 * 60e3, ETA_MAX = 10;
const conns = () => getStore({ name: "crew-bouncie", consistency: "strong" });
const tracks = () => getStore({ name: "crew-track", consistency: "strong" });
export const configured = () => !!(process.env.BOUNCIE_CLIENT_ID && process.env.BOUNCIE_CLIENT_SECRET);

// ---------- connection (saved encrypted, like QuickBooks)
const encKey = () => crypto.createHash("sha256").update(`kkbouncie|${process.env.BOUNCIE_CLIENT_SECRET || ""}`).digest();
async function getConn() {
  const box = await conns().get("conn", { type: "json" });
  if (!box?.data) return null;
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", encKey(), Buffer.from(box.iv, "base64"));
    d.setAuthTag(Buffer.from(box.tag, "base64"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(box.data, "base64")), d.final()]).toString());
  } catch { return null; }
}
async function putConn(c) {
  const iv = crypto.randomBytes(12), e = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const data = Buffer.concat([e.update(JSON.stringify(c)), e.final()]);
  await conns().setJSON("conn", { iv: iv.toString("base64"), tag: e.getAuthTag().toString("base64"), data: data.toString("base64") });
}
export async function connectUrl() {
  const state = crypto.randomBytes(18).toString("base64url");
  await conns().setJSON(`state_${state}`, { at: Date.now() });
  return `${AUTH}/dialog/authorize?${new URLSearchParams({ client_id: process.env.BOUNCIE_CLIENT_ID, response_type: "code", redirect_uri: REDIRECT, state })}`;
}
async function askToken(grant) {
  const r = await fetch(`${AUTH}/oauth/token`, { method: "POST", signal: AbortSignal.timeout(8000), headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ client_id: process.env.BOUNCIE_CLIENT_ID, client_secret: process.env.BOUNCIE_CLIENT_SECRET, redirect_uri: REDIRECT, ...grant }) }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => null) : null;
  if (!d?.access_token) console.error("Bouncie sign-in:", r ? r.status : "no answer", grant.grant_type);
  return d?.access_token ? d : null;
}
const withToken = (c, t) => ({ ...c, access: t.access_token, refresh: t.refresh_token || c.refresh || "", exp: Date.now() + (Number(t.expires_in) || 3600) * 1000 - 120000 });
export async function finishConnect(params) {
  const state = params.get("state") || "", code = params.get("code") || "", s = conns();
  const saved = state && (await s.get(`state_${state}`, { type: "json" }));
  if (state) await s.delete(`state_${state}`);
  if (!saved || Date.now() - saved.at > 15 * 60000) return { ok: false, msg: "That link expired. Go back to the crew app and tap Connect again." };
  if (params.get("error") || !code) return { ok: false, msg: "Bouncie connection was cancelled." };
  const t = await askToken({ grant_type: "authorization_code", code });
  if (!t) return { ok: false, msg: "Bouncie refused the connection. Check the keys and the redirect address, then try again." };
  await putConn(withToken({ code }, t));
  const v = await truck().catch(() => null);
  if (!v) { await disconnect(); return { ok: false, msg: "Connected to Bouncie, but it didn't show exactly one truck with a location, so nothing was saved." }; }
  await putConn({ ...(await getConn()), truck: v.name });
  return { ok: true, msg: `Connected to ${v.name}. On way texts will now include a live map link.` };
}
export async function status() {
  if (!configured()) return { configured: false, connected: false };
  const c = await getConn();
  return { configured: true, connected: !!c?.access, truck: c?.truck || "" };
}
export async function disconnect() { await conns().delete("conn"); }

async function bouncie(path, retry = true) {
  let c = await getConn();
  if (!c?.access) throw new Error("Bouncie isn't connected");
  if (c.exp < Date.now()) {
    const t = (c.refresh && (await askToken({ grant_type: "refresh_token", refresh_token: c.refresh }))) || (await askToken({ grant_type: "authorization_code", code: c.code }));
    if (!t) throw new Error("Bouncie needs to be reconnected (Office)");
    c = withToken(c, t); await putConn(c);
  }
  const r = await fetch(API + path, { signal: AbortSignal.timeout(8000), headers: { Authorization: c.access, accept: "application/json" } });
  if (r.status === 401 && retry) { await putConn({ ...c, exp: 0 }); return bouncie(path, false); }
  if (!r.ok) throw new Error(`Bouncie answered ${r.status}`);
  return r.json();
}
async function truck() {
  const want = String(process.env.BOUNCIE_IMEI || "").trim();
  const list = (await bouncie("/vehicles")).filter((v) => v?.imei && (!want || String(v.imei) === want));
  const v = list.length === 1 ? list[0] : null, l = v?.stats?.location;
  if (!Number.isFinite(l?.lat) || !Number.isFinite(l?.lon)) return null;
  return { imei: String(v.imei), name: v.nickName || [v.model?.year, v.model?.make, v.model?.name].filter(Boolean).join(" ") || "your truck",
    lat: l.lat, lng: l.lon, heading: Number(l.heading) || 0, at: Date.parse(v.stats.lastUpdated) || Date.now() };
}

// ---------- distances
export function meters(a, b) {
  const r = Math.PI / 180, x = (b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r), y = (b.lat - a.lat) * r;
  return Math.hypot(x, y) * 6371000;
}
// Closest a route segment p→q gets to point d
function segment(p, q, d) {
  const k = Math.cos(d.lat * Math.PI / 180), px = (p.lng - d.lng) * k, py = p.lat - d.lat, dx = (q.lng - p.lng) * k, dy = q.lat - p.lat;
  const len = dx * dx + dy * dy, t = len ? Math.max(0, Math.min(1, -(px * dx + py * dy) / len)) : 0;
  return Math.hypot(px + t * dx, py + t * dy) * Math.PI / 180 * 6371000;
}
export function decodeLine(s) {
  const out = []; let i = 0, lat = 0, lng = 0;
  const next = () => { let n = 0, sh = 0, b; do { b = s.charCodeAt(i++) - 63; n |= (b & 31) << sh; sh += 5; } while (b >= 32); return n & 1 ? ~(n >> 1) : n >> 1; };
  while (i < s.length) { lat += next(); lng += next(); out.push({ lat: lat / 1e5, lng: lng / 1e5 }); }
  return out;
}
// Did the truck already reach the job since the text went out? true / false / null (can't tell)
async function reached(rec) {
  let list;
  try { list = await bouncie(`/trips?${new URLSearchParams({ imei: rec.imei, gpsFormat: "polyline", startsAfter: new Date(rec.sentAt - 4 * 3600e3).toISOString() })}`); }
  catch (e) { console.error("Bouncie route check:", e.message); return null; }
  let unsure = false;
  for (const t of Array.isArray(list) ? list : []) {
    if (t.endTime && Date.parse(t.endTime) < rec.sentAt) continue; // finished before the text
    const pts = typeof t.gps === "string" ? decodeLine(t.gps) : [];
    if (!pts.length) { unsure = true; continue; }
    for (let i = 0; i < pts.length; i++) if (segment(pts[Math.max(0, i - 1)], pts[i], rec.dest) <= ARRIVE_M) return true;
  }
  return unsure ? null : false;
}

// ---------- links
const ID = /^[A-Za-z0-9_-]{12}$/;
export async function startTrack({ eventId, address, minutes, phone }) {
  const s = tracks();
  await s.delete("active"); // whatever happens next, the previous customer's link is over
  if (!configured() || !(await getConn())?.access) return {};
  const where = String(address || "").trim(), key = process.env.GOOGLE_PLACES_API_KEY;
  if (where.length < 8 || !key) return {};
  const full = /\bWI\b|Wisconsin/i.test(where) ? where : `${where}, WI`;
  const [dest, v] = await Promise.all([lookup(full, key), truck()]);
  if (!dest || dest.fail || !v) return {};
  if (typeof phone?.lat === "number" && typeof phone?.lng === "number" && meters(phone, v) > 2500) { console.log("Live map link left out: the truck isn't with this phone."); return {}; }
  if (meters(v, dest) <= ARRIVE_M) return {}; // already there
  const now = Date.now(), id = crypto.randomBytes(9).toString("base64url");
  for (const b of (await s.list()).blobs) if (ID.test(b.key)) { const r = await s.get(b.key, { type: "json" }); if (!r || r.sentAt + HOURS2 < now) await s.delete(b.key); }
  await s.setJSON(id, { eventId, address: full, imei: v.imei, dest: { lat: dest.lat, lng: dest.lng }, start: { lat: v.lat, lng: v.lng }, sentAt: now, checked: now, quoted: minutes,
    arriveAt: now + minutes * 60000, etaAt: now, etas: 0, left: false, pos: null });
  await s.setJSON("active", { id });
  return { id, url: `https://kazzykohauling.com/t/${id}` };
}

// What the customer's page gets. Location is only ever in the "live" answer.
export async function viewTrack(id) {
  if (!ID.test(id)) return { state: "ended" };
  const s = tracks(), rec = await s.get(id, { type: "json" }), now = Date.now();
  if (!rec) return { state: "ended" };
  if (rec.arrived) return { state: now - rec.arrived < HOURS2 ? "arrived" : "ended" };
  if (now - rec.sentAt >= HOURS2 || (await s.get("active", { type: "json" }))?.id !== id) return { state: "ended" };
  const arrived = async () => { await s.setJSON(id, { arrived: now, sentAt: rec.sentAt }); await s.delete("active"); return { state: "arrived" }; }; // location wiped
  const wait = { state: "waiting", minutes: shown(rec.arriveAt, now) };

  if (!rec.pos || now - rec.checked >= FRESH) {
    let v;
    try { v = await truck(); } catch (e) { console.error("Bouncie location:", e.message); }
    if (!v) return wait;
    if (meters(v, rec.dest) <= ARRIVE_M || (rec.pos && segment(rec.pos, v, rec.dest) <= ARRIVE_M)) return arrived();
    if (now - rec.checked > GAP) { // nobody was watching for a while: look at the route before showing anything
      const r = await reached(rec);
      if (r === true) return arrived();
      if (r === null && now > rec.sentAt + (rec.quoted + 10) * 60000) return wait;
    }
    rec.checked = now; rec.pos = { lat: v.lat, lng: v.lng, heading: v.heading, at: v.at };
    rec.left = rec.left || meters(v, rec.start) > LEAVE_M;
    rec.far = Math.max(rec.far || 0, meters(rec.start, rec.dest));
    rec.done = Math.max(rec.done || 0, Math.min(1, 1 - meters(v, rec.dest) / rec.far)); // share of the way there, for the progress bar; never goes backwards
    if (now - rec.etaAt > ETA_EVERY && rec.etas < ETA_MAX) {
      const t = await driveTime(v.lat, v.lng, rec.address, process.env.GOOGLE_PLACES_API_KEY).catch(() => null);
      rec.etaAt = now; rec.etas++;
      if (t?.secs >= 0) rec.arriveAt = now + t.secs * 1000;
    }
    // Another On way text may have ended this link while Bouncie was answering
    if ((await s.get("active", { type: "json" }))?.id !== id) return { state: "ended" };
    await s.setJSON(id, rec);
  }
  const minutes = shown(rec.arriveAt, now);
  const clock = Math.max(Math.ceil(rec.arriveAt / 300000), Math.ceil((now + 60000) / 300000)) * 300000; // "Arriving around 9:25"
  if (!rec.left) return { state: "leaving", minutes, clock, home: rec.dest }; // the customer's own address only, never the truck
  return { state: "live", minutes, clock, done: Math.round(rec.done * 100) / 100, lat: rec.pos.lat, lng: rec.pos.lng, heading: rec.pos.heading, age: Math.max(0, Math.round((now - rec.pos.at) / 1000)), home: rec.dest };
}
const shown = (at, now) => Math.max(5, Math.ceil((at - now) / 300000) * 5); // next 5-minute mark, like the text
