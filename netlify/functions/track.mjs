// What the customer's live map page (kazzykohauling.com/t/<code>) asks every 10 seconds. Public, but only answers for a
// working private code; see netlify/lib/tracking.mjs for when a link ends.
import { viewTrack } from "../lib/tracking.mjs";
export default async (req, context) => {
  let body;
  try { body = await viewTrack(String(context.params?.id || "")); }
  catch (e) { console.error("Live map:", e.message); body = { state: "waiting" }; }
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json", "cache-control": "no-store", "x-robots-tag": "noindex" } });
};
export const config = { path: "/api/track/:id", method: "GET" };
