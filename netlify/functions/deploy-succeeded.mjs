// Runs automatically after every successful Netlify deploy.
// Tells Bing (and the other IndexNow search engines) which pages changed, so they recrawl fast.
// ChatGPT search mostly uses Bing's index, so this is how new/updated pages reach ChatGPT.
// It compares each page's <lastmod> in sitemap.xml with what it sent last time and only sends changed pages.
// The key file (44c5cbc0099f28d099a1224adc48bece.txt) in the site root proves we own the domain. Don't delete it.
import { connectLambda, getStore } from "@netlify/blobs";

const HOST = "kazzykohauling.com";
const KEY = "44c5cbc0099f28d099a1224adc48bece";

export const handler = async (event) => {
  connectLambda(event);
  try {
    const xml = await (await fetch(`https://${HOST}/sitemap.xml`)).text();
    const pages = [...xml.matchAll(/<loc>([^<]+)<\/loc>(?:<lastmod>([^<]+)<\/lastmod>)?/g)].map((m) => ({ url: m[1], lastmod: m[2] || "" }));
    const store = getStore("indexnow");
    const sent = (await store.get("sent", { type: "json" })) || {};
    const changed = pages.filter((p) => sent[p.url] !== p.lastmod);
    if (!changed.length) return { statusCode: 200, body: "IndexNow: nothing changed" };
    const res = await fetch("https://api.indexnow.org/indexnow", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host: HOST, key: KEY, keyLocation: `https://${HOST}/${KEY}.txt`, urlList: changed.map((p) => p.url) }),
    });
    if (res.ok) {
      for (const p of changed) sent[p.url] = p.lastmod;
      await store.setJSON("sent", sent);
    }
    console.log(`IndexNow: sent ${changed.length} URLs, status ${res.status}`);
    return { statusCode: 200, body: `IndexNow ${res.status}` };
  } catch (e) {
    console.log("IndexNow failed:", e.message);
    return { statusCode: 200, body: "IndexNow failed" };
  }
};
