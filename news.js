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

  // Google occasionally throttles datacenter IPs with a temporary HTTP 503.
  // Retry up to 4 times with growing gaps (0.8s, 1.6s, 3.2s). Later attempts
  // use a cache-buster and the US-edition endpoint, since throttling is
  // often per-endpoint — a different path usually gets through.
  let resp = null;
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const attemptUrl =
        attempt < 2
          ? attempt === 0
            ? rssUrl
            : rssUrl + "&cb=" + attempt
          : rssUrl.replace("hl=en-IN", "hl=en-US").replace("gl=IN", "gl=US") + "&cb=" + attempt;
      resp = await fetch(attemptUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
          Accept: "application/rss+xml, application/xml, text/xml",
        },
        cf: { cacheTtl: 240 },
      });
      if (resp.ok) break;
      lastError = new Error("Google News returned HTTP " + resp.status);
      if (resp.status !== 503 && resp.status !== 429 && resp.status !== 502) break;
    } catch (e) {
      resp = null;
      lastError = e;
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
  }

  let items = [];
  let sourceName = "Google News (India)";
  if (resp && resp.ok) {
    items = parseRss(await resp.text(), limit);
  }

  // Fallback: Bing News RSS (different provider — usually not throttled at
  // the same time). Some queries (notably banking ones) get persistent
  // Google 503s from datacenter IPs, so this keeps every sector LIVE.
  if (!items.length) {
    try {
      const bingBase =
        "https://www.bing.com/news/search?" +
        new URLSearchParams({ q, format: "rss", mkt: "en-IN" }).toString();
      for (let bAttempt = 0; bAttempt < 2 && !items.length; bAttempt++) {
        const bresp = await fetch(bAttempt === 0 ? bingBase : bingBase + "&cb=" + bAttempt, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
            Accept: "application/rss+xml, application/xml, text/xml",
          },
          cf: { cacheTtl: 240 },
        });
        if (bresp.ok) {
          const bitems = parseRss(await bresp.text(), limit);
          bitems.forEach((it) => {
            if (!it.source) it.source = "Bing News";
          });
          if (bitems.length) {
            items = bitems;
            sourceName = "Bing News (fallback)";
          }
        }
        if (!items.length && bAttempt === 0)
          await new Promise((r) => setTimeout(r, 900));
      }
    } catch (e) {
      lastError = e;
    }
  }

  // Last resort: retry with a simplified query — long stock queries
  // ("XYZ share news India") sometimes return nothing or throttle harder.
  if (!items.length) {
    const simpleQ = q.replace(/\s+(share|news|price|India|NSE|BSE)\b.*$/i, "").trim();
    if (simpleQ && simpleQ !== q) {
      const H = {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
        Accept: "application/rss+xml, application/xml, text/xml",
      };
      try {
        const sUrl =
          "https://news.google.com/rss/search?" +
          new URLSearchParams({ q: simpleQ, hl: "en-IN", gl: "IN", ceid: "IN:en" }).toString();
        const sr = await fetch(sUrl, { headers: H, cf: { cacheTtl: 240 } });
        if (sr.ok) {
          const si = parseRss(await sr.text(), limit);
          if (si.length) { items = si; sourceName = "Google News (India)"; }
        }
      } catch (e) { lastError = e; }
      if (!items.length) {
        try {
          const sbUrl =
            "https://www.bing.com/news/search?" +
            new URLSearchParams({ q: simpleQ, format: "rss", mkt: "en-IN" }).toString();
          const sbr = await fetch(sbUrl, { headers: H, cf: { cacheTtl: 240 } });
          if (sbr.ok) {
            const si = parseRss(await sbr.text(), limit);
            si.forEach((it) => { if (!it.source) it.source = "Bing News"; });
            if (si.length) { items = si; sourceName = "Bing News (fallback)"; }
          }
        } catch (e) { lastError = e; }
      }
    }
  }

  if (!items.length) {
    return Response.json(
      {
        error: "News sources busy, please retry in a minute",
        detail: String(lastError || "no items returned"),
      },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  const payload = {
    query: q,
    source: sourceName,
    fetchedAt: new Date().toISOString(),
    items,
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
