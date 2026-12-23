// Drive time with live traffic. Asks Google's Routes API first; if Google refuses it for this key (Dec 22, 2026:
// "Permission denied on the service"), asks Places (already used for address search), which can return the same drive time.
export async function driveTime(lat, lng, address, key) {
  const ask = async (label, url, mask, body) => {
    const g = await fetch(url, { method: "POST", signal: AbortSignal.timeout(6000), headers: { "content-type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": mask }, body: JSON.stringify(body) }).catch(() => null);
    const d = g ? await g.json().catch(() => ({})) : {};
    if (g && g.ok) return d;
    const why = (d?.error?.details || []).map((x) => x.reason).filter(Boolean).join(",");
    console.error(`Drive time (${label}):`, g ? g.status : "no answer", d?.error?.status || "", why, String(d?.error?.message || "").slice(0, 200));
    return null;
  };
  const origin = { latitude: lat, longitude: lng };
  const r = await ask("Routes", "https://routes.googleapis.com/directions/v2:computeRoutes", "routes.duration,routes.distanceMeters",
    { origin: { location: { latLng: origin } }, destination: { address }, travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE", regionCode: "us" });
  let leg = r?.routes?.[0];
  if (!leg) {
    const p = await ask("Places", "https://places.googleapis.com/v1/places:searchText", "places.formattedAddress,routingSummaries",
      { textQuery: address, regionCode: "us", pageSize: 1, locationBias: { circle: { center: { latitude: 43.0389, longitude: -88.0565 }, radius: 50000 } },
        routingParameters: { origin, travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE" } });
    if (!r && !p) return { error: "Couldn't get the drive time from Google.", status: 502 };
    // Only trust it when Google matched the same house number, so a customer never gets the time to a different place
    const num = (address.match(/^\s*(\d+)\b/) || [])[1], hit = String(p?.places?.[0]?.formattedAddress || "");
    if (num && new RegExp(`\\b${num}\\b`).test(hit)) leg = p.routingSummaries?.[0]?.legs?.[0];
  }
  const secs = parseInt(leg?.duration, 10);
  return secs >= 0 ? { secs, meters: leg.distanceMeters || 0 } : { error: "Google couldn't find a route to that address.", status: 404 };
}
