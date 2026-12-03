// Address suggestions for the "Service address" fields (website forms and the phone booking tool).
//   GET /api/places?q=1200 n water&s=<session>   -> up to 5 address suggestions
//   GET /api/places?id=<placeId>&s=<session>  -> the chosen address, ZIP and county
//
// Uses Google Places API (New) with the same key as the review widget (GOOGLE_PLACES_API_KEY),
// so the key never reaches the browser. One session token per address typed: the suggestion
// requests are then free and only the final address lookup counts (Place Details Essentials,
// 10,000 free a month). Suggestions are limited to US street addresses, biased to the Milwaukee area.

const BIAS = { circle: { center: { latitude: 43.0389, longitude: -88.0565 }, radius: 50000 } };
const ALLOWED = /(^|\.)kazzykohauling\.com$|\.netlify\.app$|^localhost$/;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function allowedOrigin(req) {
  const from = req.headers.get("origin") || req.headers.get("referer") || "";
  try { return ALLOWED.test(new URL(from).hostname); } catch { return false; }
}

export default async (req) => {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return json({ error: "not configured" }, 503);
  if (!allowedOrigin(req)) return json({ error: "forbidden" }, 403);

  const url = new URL(req.url);
  const session = (url.searchParams.get("s") || "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 64) || undefined;
  const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const id = (url.searchParams.get("id") || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 300);

  try {
    if (id) {
      const res = await fetch(`https://places.googleapis.com/v1/places/${id}${session ? `?sessionToken=${session}` : ""}`, {
        headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": "formattedAddress,addressComponents" },
      });
      if (!res.ok) return json({ error: "lookup failed" }, 502);
      const p = await res.json();
      const part = (type, short) => {
        const c = (p.addressComponents || []).find((x) => (x.types || []).includes(type));
        return c ? (short ? c.shortText : c.longText) : "";
      };
      return json({
        address: (p.formattedAddress || "").replace(/,\s*USA$/, ""),
        zip: part("postal_code"),
        county: part("administrative_area_level_2"),
        city: part("locality") || part("sublocality") || part("administrative_area_level_3"),
        state: part("administrative_area_level_1", true),
      });
    }

    if (q.length < 3) return json({ suggestions: [] });
    const res = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Goog-Api-Key": key },
      body: JSON.stringify({
        input: q,
        sessionToken: session,
        includedRegionCodes: ["us"],
        includedPrimaryTypes: ["street_address", "premise", "subpremise"],
        locationBias: BIAS,
      }),
    });
    if (!res.ok) return json({ suggestions: [] });
    const data = await res.json();
    const suggestions = (data.suggestions || [])
      .map((s) => s.placePrediction)
      .filter(Boolean)
      .slice(0, 5)
      .map((p) => ({
        id: p.placeId,
        main: p.structuredFormat?.mainText?.text || p.text?.text || "",
        sub: (p.structuredFormat?.secondaryText?.text || "").replace(/,\s*USA$/, ""),
      }));
    return json({ suggestions });
  } catch {
    return json({ suggestions: [] });
  }
};

export const config = { path: "/api/places" };
