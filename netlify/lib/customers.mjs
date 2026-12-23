// Customers & map (crew app → Office → Customers & map). Kazzy & Ko only: lake jobs (calendar colors 7 and 9)
// are left out by the caller.
//
// Every calendar job since Jan 1, 2026 with a phone or an address becomes part of a customer. Jobs are grouped
// by phone number (else by name + address), so a repeat customer shows once with their whole history.
// Estimate visits (title "estim…" or "site visit") count as history but not as completed jobs.
//
// Map pins: each address is looked up once with Google (same GOOGLE_PLACES_API_KEY as the address
// suggestions) and kept in the "geo-cache" blob store, so later loads cost nothing. At most 40 new
// addresses are looked up per load; the rest fill in on the next load.

import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

const ESTIMATE = /\bestim|\bsite visit\b/i;
const zipOf = (s) => (String(s || "").match(/\b(5[34]\d{3})\b/) || [])[1] || "";
const cityOf = (addr) => {
  const parts = String(addr || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (parts.length >= 3) return parts[parts.length - 2].replace(/\s+WI$/i, "");
  if (parts.length === 2) return parts[1].replace(/\s*WI\b.*$/i, "").trim();
  return "";
};
const serviceOf = (title) => {
  const t = String(title || "").split(/\s+[-–—]\s+/)[0] || "";
  return /^(junk|light|property|estate|curbside|demo|cleanout|garage|basement|hot tub|shed|deck)/i.test(t) ? t.trim() : "Junk Removal";
};
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

export function buildCustomers(jobs, today, countyOfZip, countyOfText) {
  const map = new Map();
  for (const j of jobs) {
    const key = j.phone ? `p${j.phone}` : `n${norm(j.name)}|${norm(j.address).slice(0, 24)}`;
    if (!j.phone && !j.address) continue;
    const zip = zipOf(j.address);
    const c = map.get(key) || { id: crypto.createHash("sha1").update(key).digest("hex").slice(0, 12), name: "", phone: j.phone, address: "", zip: "", city: "", county: "", jobs: [] };
    const estimate = ESTIMATE.test(j.title);
    c.jobs.push({ id: j.id, date: j.date, service: serviceOf(j.title), what: j.what, price: j.price, estimate, upcoming: j.date >= today });
    // Latest details win (the newest job's name and address)
    if (j.name && j.name !== "Job") c.name = j.name;
    if (j.address) { c.address = j.address; c.zip = zip || c.zip; c.city = cityOf(j.address) || c.city; }
    map.set(key, c);
  }
  const out = [];
  for (const c of map.values()) {
    c.jobs.sort((a, b) => (a.date < b.date ? 1 : -1));
    const done = c.jobs.filter((j) => !j.estimate && !j.upcoming);
    c.county = (countyOfZip(c.zip) || countyOfText(c.address) || "").replace(/ County$/i, "") || "Other";
    c.done = done.length;
    c.firstDate = c.jobs[c.jobs.length - 1].date;
    c.lastDate = (done[0] || c.jobs[0]).date;
    c.next = (c.jobs.filter((j) => j.upcoming).sort((a, b) => (a.date > b.date ? 1 : -1))[0] || {}).date || "";
    c.status = c.done > 1 ? "Repeat" : c.done === 1 ? "Customer" : c.next ? "Upcoming" : "Estimate only";
    c.total = done.reduce((s, j) => s + (Number(String(j.price).replace(/[^\d]/g, "")) || 0), 0);
    out.push(c);
  }
  return out.sort((a, b) => (a.lastDate < b.lastDate ? 1 : -1));
}

// ---------- address → map pin (cached)
export async function lookup(address, key) {
  // 1) Geocoding API; 2) if that API isn't turned on for this key, Places Text Search (same key as address suggestions)
  try {
    const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?region=us&address=${encodeURIComponent(address)}&key=${key}`);
    const d = await r.json();
    if (d.status === "OK" && d.results?.[0]) { const l = d.results[0].geometry.location; return { lat: l.lat, lng: l.lng }; }
    if (d.status === "ZERO_RESULTS") return { fail: true };
  } catch { /* fall through */ }
  try {
    const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "places.location" },
      body: JSON.stringify({ textQuery: address, regionCode: "us", locationBias: { circle: { center: { latitude: 43.0389, longitude: -88.0565 }, radius: 50000 } } }),
    });
    const d = await r.json();
    const l = d.places?.[0]?.location;
    if (l) return { lat: l.latitude, lng: l.longitude };
    if (r.ok) return { fail: true };
  } catch { /* give up for now */ }
  return null;
}

export async function addPins(customers, limit = 40) {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  const store = getStore({ name: "geo-cache" });
  const k = (a) => crypto.createHash("sha1").update(norm(a)).digest("hex");
  const todo = [];
  await Promise.all(customers.map(async (c) => {
    if (!c.address || c.address.length < 8) return;
    const hit = await store.get(k(c.address), { type: "json" }).catch(() => null);
    if (hit && !hit.fail) { c.lat = hit.lat; c.lng = hit.lng; }
    else if (!hit || Date.now() - (hit.t || 0) > 7 * 864e5) todo.push(c);
  }));
  let pending = 0;
  if (key) {
    const batch = todo.slice(0, limit);
    pending = todo.length - batch.length;
    for (let i = 0; i < batch.length; i += 6) {
      await Promise.all(batch.slice(i, i + 6).map(async (c) => {
        const addr = /\bWI\b/i.test(c.address) ? c.address : `${c.address}, WI`;
        const g = await lookup(addr, key);
        if (!g) { pending++; return; }
        await store.setJSON(k(c.address), { ...g, t: Date.now() });
        if (!g.fail) { c.lat = g.lat; c.lng = g.lng; }
      }));
    }
  } else pending = todo.length;
  return pending;
}
