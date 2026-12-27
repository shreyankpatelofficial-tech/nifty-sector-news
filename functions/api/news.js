/**
 * Cloudflare Pages Function — GET /api/news?q=<query>&limit=<n>
 *
 * Proxies the Google News (India) RSS feed server-side so the browser
 * never hits CORS problems and no API key is needed.
 *
 * Response: { query, source, fetchedAt, items: [{title, link, date, source}] }
 *
 * Deploy note: because this file lives in `functions/api/`, Cloudflare Pages
 * automatically serves it at /api/news when you deploy this folder.
 * Results are cached at the edge for ~4 minutes (Cache API + Cache-Control),
 * so the site's 5-minute auto-refresh always pulls fresh headlines while
 * repeated clicks in between stay fast and polite to Google's servers.
 */

// Small XML-entity decoder for RSS titles/links (Google escapes & as &amp; etc.)
function decodeEntities(s) {
  return (s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/<[^>]*>/g, "")
    .trim();
}

function extractTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? decodeEntities(m[1]) : "";
}

function parseRss(xml, limit) {
  const items = [];
  const blocks = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];
  for (const block of blocks) {
    const title = extractTag(block, "title");
    const link = extractTag(block, "link");
    if (!title || !link) continue;
    // <source url="https://publisher">Publisher Name</source>
    const srcMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/);
    items.push({
      title,
      link,
      date: extractTag(block, "pubDate"),
      source: srcMatch ? decodeEntities(srcMatch[1]) : "",
    });
    if (items.length >= limit) break;
  }
  return items;
}

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);

  const q = (url.searchParams.get("q") || "Nifty stocks India").slice(0, 120);
  const rawLimit = parseInt(url.searchParams.get("limit") || "12", 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 20) : 12;

  // --- Edge cache: same query within 15 minutes is served instantly ---
  const cache = caches.default;
  const cacheKey = new Request(url.toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const rssUrl =
    "https://news.google.com/rss/search?" +
    new URLSearchParams({ q, hl: "en-IN", gl: "IN", ceid: "IN:en" }).toString();

  let resp;
  try {
    resp = await fetch(rssUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
        Accept: "application/rss+xml, application/xml, text/xml",
      },
      cf: { cacheTtl: 240 },
    });
  } catch (e) {
    return Response.json(
      { error: "Could not reach Google News", detail: String(e) },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  if (!resp.ok) {
    return Response.json(
      { error: "Google News returned HTTP " + resp.status },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  const xml = await resp.text();
  const payload = {
    query: q,
    source: "Google News (India)",
    fetchedAt: new Date().toISOString(),
    items: parseRss(xml, limit),
  };

  const out = Response.json(payload, {
    headers: {
      "Cache-Control": "public, max-age=240",
      "Access-Control-Allow-Origin": "*",
    },
  });

  // Store a clone in the edge cache for the next visitors
  context.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}
