/**
 * Cloudflare Pages Function — GET /api/scanx?cat=<category>&limit=<n>
 *
 * Fetches the LIVE latest news list from Dhan ScanX
 * (https://scanx.trade/stock-market-news/<category>) server-side and
 * returns clean JSON: { source, cat, fetchedAt, items: [{title, link, image, time, category}] }
 *
 * Categories: latest | stocks | markets | earnings | orders-deals |
 *             corporate-actions | global | ipo
 *
 * ScanX server-renders its news cards (Angular SSR), so the headlines,
 * thumbnails (news-images.dhan.co) and article links are parsed straight
 * from the HTML. Results are edge-cached for 2 minutes, matching the
 * site's auto-refresh cadence. No API key; this is your own function.
 */

const CATS = {
  latest: "latest-news",
  stocks: "stocks",
  markets: "markets",
  earnings: "earnings",
  "orders-deals": "orders-deals",
  "corporate-actions": "corporate-actions",
  global: "global",
  ipo: "ipo",
};

const CAT_LABELS = {
  companies: "Companies",
  markets: "Markets",
  stocks: "Stocks",
  earnings: "Earnings",
  "orders-deals": "Orders & Deals",
  "corporate-actions": "Corporate Actions",
  global: "Global",
  ipo: "IPO",
  events: "Events",
};

function decodeEntities(s) {
  return (s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .trim();
}

function parseScanx(html, limit) {
  const items = [];
  const seen = new Set();
  const re = /<a\b[^>]*article-card[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && items.length < limit) {
    const block = m[1];
    const href = (m[0].match(/href="([^"]+)"/) || [])[1];
    if (!href) continue;

    let path = href;
    if (href.startsWith("http")) {
      try {
        path = new URL(href).pathname;
      } catch (e) {
        continue;
      }
    }
    if (seen.has(path)) continue;
    seen.add(path);

    const seg = path.split("/").filter(Boolean); // [stock-market-news, companies, slug, id]
    const category = CAT_LABELS[seg[1]] || seg[1] || "ScanX";

    const img = (block.match(/https:\/\/news-images\.dhan\.co\/[^"\s]+/) || [])[0] || "";

    // Text chunks: title pieces + a trailing time piece ("2 days ago", "25 Dec 26"…)
    const chunks = block
      .replace(/<[^>]+>/g, "|")
      .split("|")
      .map((c) => decodeEntities(c).replace(/\s+/g, " ").trim())
      .filter(Boolean);

    let time = "";
    const titleParts = [];
    for (const c of chunks) {
      const isTime =
        c.length < 40 &&
        /(\bago\b|^\d{1,2}\s+[A-Za-z]{3}\b|\bToday\b|\bYesterday\b)/i.test(c);
      if (!time && isTime) time = c;
      else titleParts.push(c);
    }
    const title = titleParts.join(" ").trim();
    if (!title) continue;

    items.push({
      title,
      link: "https://scanx.trade" + path,
      image: img,
      time,
      category,
    });
  }
  return items;
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);

  const catRaw = (url.searchParams.get("cat") || "latest").toLowerCase();
  const cat = CATS[catRaw] ? catRaw : "latest";
  const rawLimit = parseInt(url.searchParams.get("limit") || "18", 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 24) : 18;

  // --- Edge cache (2 minutes, matches the site's auto-refresh) ---
  const cache = caches.default;
  const cacheKey = new Request(url.toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const target = "https://scanx.trade/stock-market-news/" + CATS[cat];

  let resp = null;
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      resp = await fetch(attempt === 0 ? target : target + "?cb=" + attempt, {
        headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
        cf: { cacheTtl: 120 },
      });
      if (resp.ok) break;
      lastError = new Error("ScanX returned HTTP " + resp.status);
    } catch (e) {
      resp = null;
      lastError = e;
      await new Promise((r) => setTimeout(r, 800));
    }
  }

  if (!resp || !resp.ok) {
    return Response.json(
      { error: "Could not load ScanX live news", detail: String(lastError || "unknown") },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  const items = parseScanx(await resp.text(), limit);
  if (!items.length) {
    return Response.json(
      { error: "ScanX page format changed — no headlines parsed" },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  const out = Response.json(
    {
      source: "Dhan ScanX",
      cat,
      fetchedAt: new Date().toISOString(),
      items,
    },
    {
      headers: {
        "Cache-Control": "public, max-age=120",
        "Access-Control-Allow-Origin": "*",
      },
    }
  );

  context.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}
