// QuickBooks Online for the crew app (owner request Dec 14, 2026): the Invoice button on a job creates the
// QuickBooks invoice itself (card payments on, not emailed), so the crew can open it in the QuickBooks app
// and tap to pay on the spot. Same rules as the Claude "kazzy-quick-receipt" skill:
//   customer: match by phone, then by name; otherwise create (name, mobile, service address)
//   one line: service item (Junk Removal unless the job says otherwise), qty 1, the amount, the job description, non-taxable
//   due on receipt, today's date (Chicago), online card payment on, never emailed or texted from here
//
// Netlify environment variables (Functions scope, marked secret):
//   QBO_CLIENT_ID, QBO_CLIENT_SECRET  from developer.intuit.com → your app → Keys and credentials (Production)
//   QBO_ENV                           "sandbox" only while testing with Intuit's sample company; leave unset for real books
// Intuit redirect URI to register: https://kazzykohauling.com/api/crew/qbo/callback
// The connection (refresh token, company id) lives in the "crew-qbo" blob store. Intuit refresh tokens last
// 100 days and are renewed on every use, so it only needs reconnecting if the app goes unused that long.

import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

// OAuth endpoints come from Intuit's discovery document (cached 24 hours); the values below are only a fallback
// if Intuit's discovery document can't be reached.
const DISCOVERY = () => `https://developer.api.intuit.com/.well-known/${String(process.env.QBO_ENV || "").toLowerCase() === "sandbox" ? "openid_sandbox_configuration" : "openid_configuration"}`;
const FALLBACK = { authorization_endpoint: "https://appcenter.intuit.com/connect/oauth2", token_endpoint: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
  revocation_endpoint: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke" };
let discovered = null;
async function endpoints() {
  if (discovered && discovered.until > Date.now()) return discovered;
  try {
    const r = await fetch(DISCOVERY(), { headers: { Accept: "application/json" } });
    const d = r.ok ? await r.json() : null;
    if (d?.authorization_endpoint && d?.token_endpoint) {
      discovered = { authorization_endpoint: d.authorization_endpoint, token_endpoint: d.token_endpoint, revocation_endpoint: d.revocation_endpoint || FALLBACK.revocation_endpoint, until: Date.now() + 864e5 };
      return discovered;
    }
  } catch (e) { console.log("Intuit discovery document failed:", e.message); }
  return { ...FALLBACK, until: 0 };
}
const SCOPE = "com.intuit.quickbooks.accounting";
export const REDIRECT = "https://kazzykohauling.com/api/crew/qbo/callback";
const sandbox = () => String(process.env.QBO_ENV || "").toLowerCase() === "sandbox";
const API = () => (sandbox() ? "https://sandbox-quickbooks.api.intuit.com" : "https://quickbooks.api.intuit.com");
const MINOR = "75";
const store = () => getStore({ name: "crew-qbo", consistency: "strong" });

// The saved connection (refresh token) is encrypted (AES-256-GCM) with a key made from QBO_CLIENT_SECRET,
// which lives only in Netlify's environment variables: a copy of the blob store alone is useless.
const encKey = () => crypto.createHash("sha256").update(`kkqbo|${process.env.QBO_CLIENT_SECRET || ""}`).digest();
async function getConn() {
  const box = await store().get("conn", { type: "json" });
  if (!box?.data) return null;
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", encKey(), Buffer.from(box.iv, "base64"));
    d.setAuthTag(Buffer.from(box.tag, "base64"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(box.data, "base64")), d.final()]).toString());
  } catch { return null; } // client secret changed: reconnect
}
async function putConn(c) {
  const iv = crypto.randomBytes(12), e = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const data = Buffer.concat([e.update(JSON.stringify(c)), e.final()]);
  await store().setJSON("conn", { iv: iv.toString("base64"), tag: e.getAuthTag().toString("base64"), data: data.toString("base64") });
}

// Company lock: the app only ever connects to Kazzy & Ko Hauling's own QuickBooks company. If someone signs in
// with a different QuickBooks company on the Connect screen, the connection is refused and nothing is saved.
// (QBO_REALM_ID can override it; the Intuit test company used with QBO_ENV=sandbox isn't locked.)
const COMPANY_ID = () => String(process.env.QBO_REALM_ID || "9341456687245136").trim();

// The crew app's service names → the QuickBooks service item to use (looked up by name)
export const SERVICES = ["Junk Removal", "Demolition", "Shed Demolition", "Hot tub demolition", "Rocks & Concrete Removal", "Snow Removal", "Leaf & debris removal", "Aquatic Weed Removal"];
export function itemForService(service) {
  const s = String(service || "").toLowerCase();
  if (SERVICES.some((x) => x.toLowerCase() === s)) return SERVICES.find((x) => x.toLowerCase() === s);
  if (/snow/.test(s)) return "Snow Removal";
  if (/shed/.test(s)) return "Shed Demolition";
  if (/hot ?tub/.test(s)) return "Hot tub demolition";
  if (/demo/.test(s)) return "Demolition";
  if (/weed/.test(s)) return "Aquatic Weed Removal";
  if (/leaf|leaves/.test(s)) return "Leaf & debris removal";
  return "Junk Removal"; // Junk Removal, Curbside pickup, Property Cleanout, anything else
}

export const configured = () => !!(process.env.QBO_CLIENT_ID && process.env.QBO_CLIENT_SECRET);
const basic = () => "Basic " + Buffer.from(`${process.env.QBO_CLIENT_ID}:${process.env.QBO_CLIENT_SECRET}`).toString("base64");

// ---------- connecting (one time, from Office)
export async function connectUrl() {
  const state = crypto.randomBytes(18).toString("base64url");
  await store().setJSON(`state_${state}`, { at: Date.now() });
  const q = new URLSearchParams({ client_id: process.env.QBO_CLIENT_ID, response_type: "code", scope: SCOPE, redirect_uri: REDIRECT, state });
  return `${(await endpoints()).authorization_endpoint}?${q}`;
}
// Intuit sends the browser back here. The crew login cookie is not sent on this cross-site redirect, so the
// one-time state saved by connectUrl() (good for 15 minutes) is what proves the request started in the crew app.
export async function finishConnect(params) {
  const state = params.get("state") || "", code = params.get("code") || "", realmId = params.get("realmId") || "";
  if (params.get("error")) return { ok: false, msg: "QuickBooks connection was cancelled." };
  const s = store(), saved = state && (await s.get(`state_${state}`, { type: "json" }));
  if (state) await s.delete(`state_${state}`);
  if (!saved || Date.now() - saved.at > 15 * 60000) return { ok: false, msg: "That link expired. Go back to the crew app and tap Connect QuickBooks again." };
  if (!code || !realmId) return { ok: false, msg: "QuickBooks didn't send back a company. Try again." };
  if (!sandbox() && realmId !== COMPANY_ID()) return { ok: false, msg: "That's not the Kazzy & Ko Hauling QuickBooks company, so it wasn't connected. Sign in to QuickBooks with the Kazzy & Ko Hauling company and try again." };
  const res = await fetch((await endpoints()).token_endpoint, { method: "POST", headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }) });
  if (!res.ok) return { ok: false, msg: `QuickBooks refused the connection (${res.status}). Try again.` };
  const t = await res.json();
  await saveTokens(t, realmId);
  let company = "";
  try { company = (await qbo("GET", `companyinfo/${realmId}`)).CompanyInfo?.CompanyName || ""; } catch {}
  const conn = await getConn();
  await putConn({ ...conn, company, connectedAt: new Date().toISOString() });
  return { ok: true, msg: `Connected to ${company || "QuickBooks"}. You can close this page and go back to the crew app.` };
}
async function saveTokens(t, realmId) {
  const s = store(), old = (await getConn()) || {};
  await putConn({ ...old, realmId: realmId || old.realmId, refresh: t.refresh_token || old.refresh, access: t.access_token,
    accessExp: Date.now() + (Number(t.expires_in) || 3600) * 1000 - 120000, refreshExp: Date.now() + (Number(t.x_refresh_token_expires_in) || 8640000) * 1000 });
}
export async function status() {
  if (!configured()) return { configured: false, connected: false };
  const c = await getConn();
  const connected = !!(c && c.refresh && c.realmId && (!c.refreshExp || c.refreshExp > Date.now()));
  return { configured: true, connected, company: c?.company || "", sandbox: sandbox(), expired: !!(c && c.refresh && !connected) };
}
export async function disconnect() {
  const c = await getConn();
  if (c?.refresh) await fetch((await endpoints()).revocation_endpoint, { method: "POST", headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ token: c.refresh }) }).catch(() => {});
  await store().delete("conn");
}

// ---------- API calls
class NotConnected extends Error {}
async function accessToken(force) {
  const s = store(), c = await getConn();
  if (!c?.refresh) throw new NotConnected("QuickBooks isn't connected. Office → Connect QuickBooks.");
  if (!force && c.access && c.accessExp > Date.now()) return c;
  const res = await fetch((await endpoints()).token_endpoint, { method: "POST", headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.refresh }) });
  if (!res.ok) {
    if (res.status === 400 || res.status === 401) { await putConn({ ...c, refreshExp: 1 }); throw new NotConnected("The QuickBooks connection expired. Office → Connect QuickBooks to reconnect."); }
    console.error(`QuickBooks token refresh -> ${res.status} intuit_tid=${res.headers.get("intuit_tid") || ""}`);
    throw new Error(`QuickBooks token ${res.status}`);
  }
  await saveTokens(await res.json(), c.realmId);
  return getConn();
}
async function qbo(method, path, body, retried) {
  const c = await accessToken(false);
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${API()}/v3/company/${c.realmId}/${path}${sep}minorversion=${MINOR}`, {
    method, headers: { Authorization: `Bearer ${c.access}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401 && !retried) { await accessToken(true); return qbo(method, path, body, true); }
  const data = await res.json().catch(() => ({}));
  // intuit_tid identifies this request for Intuit support; it is logged (Netlify function logs) on every error
  const tid = res.headers.get("intuit_tid") || "";
  if (!res.ok) {
    const f = data?.Fault?.Error?.[0] || {};
    console.error(`QuickBooks ${method} ${path.split("?")[0]} -> ${res.status} intuit_tid=${tid} code=${f.code || ""} ${f.Message || ""}`);
    const err = new Error(f.Detail || f.Message || `QuickBooks ${res.status}`); err.code = f.code; err.tid = tid; throw err;
  }
  return data;
}
const query = async (q) => (await qbo("GET", `query?query=${encodeURIComponent(q)}`)).QueryResponse || {};
const esc = (v) => String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const digits = (v) => { let d = String(v || "").replace(/\D/g, ""); if (d.length === 11 && d[0] === "1") d = d.slice(1); return d; };
const pretty = (d) => (d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d);
const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
const todayChicago = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());

// "6418 N 51st St, Milwaukee, WI 53223" → QuickBooks address parts (falls back to one line)
export function addressOf(text) {
  const t = String(text || "").replace(/,?\s*(USA|United States)$/i, "").trim();
  const m = t.match(/^(.*?),\s*([^,]+?),\s*([A-Z]{2})\s*(\d{5})?(?:-\d{4})?$/i);
  if (m) return { Line1: m[1].trim(), City: m[2].trim(), CountrySubDivisionCode: m[3].toUpperCase(), PostalCode: m[4] || undefined, Country: "US" };
  const z = t.match(/(\d{5})\s*$/);
  return t ? { Line1: t.slice(0, 500), PostalCode: z ? z[1] : undefined, Country: "US" } : undefined;
}

async function allCustomers() {
  const out = [];
  for (let start = 1; start < 5000; start += 1000) {
    const r = await query(`select * from Customer where Active = true startposition ${start} maxresults 1000`);
    const list = r.Customer || [];
    out.push(...list);
    if (list.length < 1000) break;
  }
  return out;
}
const phonesOf = (c) => [c.PrimaryPhone, c.Mobile, c.AlternatePhone].map((p) => digits(p?.FreeFormNumber)).filter((d) => d.length === 10);

// Find the customer: phone first, then name. A name match with a different phone on file is the one case
// the crew decides (same person with a new number, or a different person with the same name).
export async function findCustomer({ name, phone, customerId, newCustomer }) {
  if (customerId) {
    const c = (await qbo("GET", `customer/${encodeURIComponent(customerId)}`)).Customer;
    return { customer: c };
  }
  const d = digits(phone), all = await allCustomers();
  if (!newCustomer) {
    const byPhone = d.length === 10 ? all.filter((c) => phonesOf(c).includes(d)) : [];
    if (byPhone.length) return { customer: byPhone.find((c) => norm(c.DisplayName) === norm(name)) || byPhone[0], matched: "phone" };
    const byName = all.filter((c) => norm(c.DisplayName) === norm(name));
    if (byName.length) {
      const noPhone = byName.filter((c) => !phonesOf(c).length);
      if (noPhone.length === byName.length && byName.length === 1) return { customer: byName[0], matched: "name", addPhone: true };
      return { choose: byName.map((c) => ({ id: c.Id, name: c.DisplayName, phone: phonesOf(c)[0] ? pretty(phonesOf(c)[0]) : "", address: [c.BillAddr?.Line1, c.BillAddr?.City].filter(Boolean).join(", ") })) };
    }
  }
  return { create: true, taken: new Set(all.map((c) => norm(c.DisplayName))) };
}

async function createCustomer({ name, phone, address, email }, taken) {
  const d = digits(phone), parts = name.trim().split(/\s+/);
  let display = name.trim();
  // Display names must be unique in QuickBooks; a second "John Smith" gets his last 4 digits added
  if (taken && taken.has(norm(display))) display = `${display} ${d.slice(-4) || "2"}`;
  const addr = addressOf(address);
  const body = { DisplayName: display.slice(0, 500), GivenName: parts[0]?.slice(0, 100), FamilyName: parts.length > 1 ? parts.slice(1).join(" ").slice(0, 100) : undefined,
    Mobile: d.length === 10 ? { FreeFormNumber: pretty(d) } : undefined, PrimaryEmailAddr: email ? { Address: email } : undefined, BillAddr: addr, ShipAddr: addr };
  try { return (await qbo("POST", "customer", body)).Customer; }
  catch (e) {
    if (String(e.code) !== "6240") throw e; // 6240 = duplicate name (also used by a vendor or employee)
    return (await qbo("POST", "customer", { ...body, DisplayName: `${display} (customer)` })).Customer;
  }
}

const cache = {};
async function itemId(name) {
  if (cache[name]) return cache[name];
  let it = (await query(`select * from Item where Name = '${esc(name)}'`)).Item?.[0];
  if (!it && name !== "Junk Removal") it = (await query(`select * from Item where Name = 'Junk Removal'`)).Item?.[0];
  if (!it) throw new Error(`QuickBooks has no "${name}" item.`);
  return (cache[name] = { id: it.Id, name: it.Name });
}
// QuickBooks only numbers API-made invoices itself when custom transaction numbers are on, so the app picks
// the next number in the shared invoice / sales receipt sequence (e.g. receipt 1257, invoice 1258 → 1259).
async function nextDocNumber() {
  let max = 0;
  for (const t of ["Invoice", "SalesReceipt"]) {
    const rows = (await query(`select * from ${t} orderby MetaData.CreateTime desc maxresults 50`))[t] || [];
    for (const r of rows) { const n = /^\d{1,9}$/.test(String(r.DocNumber || "")) ? Number(r.DocNumber) : 0; if (n > max) max = n; }
  }
  return max ? String(max + 1) : undefined;
}
async function dueOnReceipt() {
  if (cache.term !== undefined) return cache.term;
  const t = (await query("select * from Term where Active = true")).Term || [];
  return (cache.term = (t.find((x) => /due on receipt/i.test(x.Name)) || {}).Id || null);
}

// The whole Invoice button: customer → invoice. Returns { choose } when the crew needs to pick a customer,
// { duplicate } when this customer already has an invoice for this amount today (unless force).
export async function createInvoice(b) {
  const name = String(b.name || "").trim(), amount = Number(String(b.amount || "").replace(/[$,\s]/g, ""));
  const description = String(b.description || "").trim().slice(0, 4000), service = itemForService(b.service);
  if (name.length < 2) return { status: 400, body: { error: "Type the customer's name." } };
  if (!(amount > 0 && amount < 100000)) return { status: 400, body: { error: "Type the amount, e.g. 200." } };
  // Tip picked on the crew app's tip screen (QuickBooks skips its own tip screen when an open invoice is tapped to pay)
  const tip = Math.round(Number(b.tip || 0) * 100) / 100;
  if (!(tip >= 0 && tip <= 5000)) return { status: 400, body: { error: "Check the tip amount." } };
  try {
    const found = await findCustomer(b);
    if (found.choose) return { status: 409, body: { choose: found.choose } };
    let customer = found.customer;
    if (found.create) customer = await createCustomer(b, found.taken);
    else if (found.addPhone && digits(b.phone).length === 10) {
      customer = (await qbo("POST", "customer", { Id: customer.Id, SyncToken: (await qbo("GET", `customer/${customer.Id}`)).Customer.SyncToken, sparse: true, Mobile: { FreeFormNumber: pretty(digits(b.phone)) } })).Customer;
    }
    const today = todayChicago();
    if (!b.force) {
      const same = ((await query(`select * from Invoice where CustomerRef = '${esc(customer.Id)}' and TxnDate = '${today}'`)).Invoice || [])
        .find((i) => Math.abs(Number(i.TotalAmt) - amount - tip) < 0.005);
      if (same) return { status: 409, body: { duplicate: { id: same.Id, number: same.DocNumber, total: Number(same.TotalAmt), customer: customer.DisplayName, link: invoiceLink(same.Id) } } };
    }
    const tipItem = tip ? await itemId("Tip") : null;
    const item = await itemId(service), term = await dueOnReceipt(), addr = addressOf(b.address);
    const inv = (await qbo("POST", "invoice", {
      CustomerRef: { value: customer.Id }, TxnDate: today, DocNumber: await nextDocNumber(), ...(term ? { SalesTermRef: { value: term } } : { DueDate: today }),
      Line: [{ DetailType: "SalesItemLineDetail", Amount: Math.round(amount * 100) / 100, Description: description || undefined,
        SalesItemLineDetail: { ItemRef: { value: item.id }, Qty: 1, UnitPrice: Math.round(amount * 100) / 100, TaxCodeRef: { value: "NON" }, ServiceDate: today } },
        ...(tip ? [{ DetailType: "SalesItemLineDetail", Amount: tip, Description: "Tip", SalesItemLineDetail: { ItemRef: { value: tipItem.id }, Qty: 1, UnitPrice: tip, TaxCodeRef: { value: "NON" } } }] : [])],
      AllowOnlineCreditCardPayment: true, AllowOnlineACHPayment: false, EmailStatus: "NotSet", PrintStatus: "NotSet",
      ...(addr ? { ShipAddr: addr, BillAddr: addr } : {}), ...(b.email ? { BillEmail: { Address: String(b.email).trim() } } : {}),
      PrivateNote: `Crew app (${String(b.by || "Ben").slice(0, 20)}): card / tap to pay on site`,
    })).Invoice;
    if (b.jobId) await store().setJSON(`job_${b.jobId}`, { id: inv.Id, number: inv.DocNumber, total: Number(inv.TotalAmt), at: new Date().toISOString() });
    return { status: 200, body: { ok: true, tip, id: inv.Id, number: inv.DocNumber, total: Number(inv.TotalAmt), customer: customer.DisplayName,
      newCustomer: !!found.create, matched: found.matched || "", item: item.name, link: invoiceLink(inv.Id) } };
  } catch (e) {
    if (e instanceof NotConnected) return { status: 409, body: { error: e.message, connect: true } };
    console.error("QuickBooks invoice:", e);
    return { status: 502, body: { error: `QuickBooks said: ${e.message}`.slice(0, 300) + (e.tid ? ` (ref ${e.tid})` : "") } };
  }
}
// Intuit's deep-link form (the same one Intuit's own tools use): signs in if needed, picks the right company and
// opens the invoice; on Android the QuickBooks app is registered for qbo.intuit.com links.
export const invoiceLink = (id) => `https://${sandbox() ? "app.sandbox.qbo.intuit.com" : "qbo.intuit.com"}/app/login?pagereq=${encodeURIComponent(`invoice?txnId=${id}`)}&deeplinkcompanyid=${COMPANY_ID()}`;
// Today's jobs that got an invoice from the Invoice button. Invoices since deleted or voided in QuickBooks are
// dropped (and forgotten), so the job's button goes back to plain "Invoice".
export async function invoicedJobs(ids) {
  const s = store(), saved = {};
  for (const id of ids) { const v = await s.get(`job_${id}`, { type: "json" }); if (v) saved[id] = v; }
  const jobIds = Object.keys(saved);
  if (!jobIds.length) return {};
  let alive = null;
  try {
    const list = jobIds.map((j) => `'${esc(saved[j].id)}'`).join(", ");
    const rows = (await query(`select * from Invoice where Id in (${list})`)).Invoice || [];
    alive = new Map(rows.filter((r) => !/voided/i.test(String(r.PrivateNote || "")) && Number(r.TotalAmt) > 0).map((r) => [String(r.Id), r]));
  } catch (e) { console.log("Invoice check failed:", e.message); } // QuickBooks unreachable: show what was saved
  const out = {};
  for (const j of jobIds) {
    const v = saved[j], row = alive ? alive.get(String(v.id)) : v;
    if (!row) { await s.delete(`job_${j}`); continue; }
    out[j] = { number: row.DocNumber || v.number, total: Number(row.TotalAmt ?? v.total), link: invoiceLink(v.id) };
  }
  return out;
}
