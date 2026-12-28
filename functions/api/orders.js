/**
 * Cloudflare Pages Function — GET /api/orders?limit=<n>
 *
 * Latest company announcements from the exchanges, with order-related
 * filings first. Sources, in order:
 *   1. NSE corporate-announcements JSON API (with cookie handshake)
 *   2. NSE official announcements RSS (fallback)
 *   3. BSE announcements API (best effort — BSE bot protection often 403s
 *      datacenter IPs; failures here are ignored gracefully)
 *   4. Dhan ScanX "Orders & Deals" news (fallback so the page never blanks)
 *
 * Response: { source, fetchedAt, items: [{ticker, company, exchange, type,
 *             subject, summary, pdfUrl, sourceUrl, date}] }
 * Edge-cached for 5 minutes. No API key; this is your own function.
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

const ORDER_RE =
  /bagging|receiving of orders|work order|orders?\s+received|received.*orders?|letter of intent|\bLOI\b|contract.*(award|bagged)|\bbagged\b.*order|awarded.*(contract|order|tender)|tender.*(won|award)|wins?.*\border\b|order.*worth/i;

function classify(subject, summary) {
  return ORDER_RE.test((subject || "") + " " + (summary || "")) ? "order" : "notice";
}

function parseDate(s) {
  const t = Date.parse(s || "");
  return isNaN(t) ? 0 : t;
}

function cleanText(s) {
  return (s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------- Source 1: NSE JSON API (cookie handshake, like the NSE website) ----------
async function fetchNseApi() {
  let cookie = "";
  try {
    const home = await fetch("https://www.nseindia.com/", { headers: { "User-Agent": UA } });
    const setCookies =
      home.headers.getSetCookie && home.headers.getSetCookie().length
        ? home.headers.getSetCookie()
        : home.headers.get("set-cookie")
          ? [home.headers.get("set-cookie")]
          : [];
    cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
  } catch (e) {
    /* cookie handshake is best-effort */
  }

  const resp = await fetch(
    "https://www.nseindia.com/api/corporate-announcements?index=equities",
    {
      headers: {
        "User-Agent": UA,
        Referer: "https://www.nseindia.com/companies-listing/corporate-filings-announcements",
        Accept: "application/json, text/plain, */*",
        ...(cookie ? { Cookie: cookie } : {}),
      },
    }
  );
  if (!resp.ok) throw new Error("NSE API HTTP " + resp.status);

  const arr = await resp.json();
  if (!Array.isArray(arr)) throw new Error("NSE API bad shape");
  return arr.map((r) => {
    const subject = cleanText(r.desc || "Announcement");
    const summary = cleanText(r.attchmntText || "").slice(0, 260);
    const sym = r.symbol || "";
    return {
      ticker: sym,
      company: cleanText(r.sm_name || sym),
      exchange: "NSE",
      type: classify(subject, summary),
      subject,
      summary,
      pdfUrl: r.attchmntFile || "",
      sourceUrl: sym
        ? "https://www.nseindia.com/companies-listing/corporate-filings-announcements?symbol=" +
          encodeURIComponent(sym) +
          "&tabIndex=equity"
        : "https://www.nseindia.com/companies-listing/corporate-filings-announcements",
      date: r.an_dt || r.exchdisstime || "",
    };
  });
}

// ---------- Source 2: NSE official RSS ----------
async function fetchNseRss() {
  const resp = await fetch("https://nsearchives.nseindia.com/content/RSS/Online_announcements.xml", {
    headers: { "User-Agent": UA },
    cf: { cacheTtl: 300 },
  });
  if (!resp.ok) throw new Error("NSE RSS HTTP " + resp.status);
  const xml = await resp.text();
  const blocks = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];
  return blocks.map((b) => {
    const tag = (t) => {
      const m = b.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`));
      return m ? cleanText(m[1].replace(/<!\[CDATA\[|\]\]>/g, "")) : "";
    };
    const desc = tag("description");
    const [summaryPart, subjectPart] = desc.split("|SUBJECT:");
    const subject = cleanText((subjectPart || "").replace(/-XBRL$/i, "") || "Announcement");
    const summary = cleanText(summaryPart || desc);
    const link = tag("link");
    return {
      ticker: "",
      company: tag("title"),
      exchange: "NSE",
      type: classify(subject, summary),
      subject,
      summary: summary.slice(0, 260),
      pdfUrl: /\.pdf($|\?)/i.test(link) ? link : "",
      sourceUrl: link || "https://www.nseindia.com/companies-listing/corporate-filings-announcements",
      date: tag("pubDate"),
    };
  });
}

// ---------- Source 3: BSE announcements API (best effort) ----------
function istDate(offsetDays) {
  const d = new Date(Date.now() - offsetDays * 864e5);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
  const [y, mo, dd] = parts.split("-");
  return dd + mo + y; // DDMMYYYY
}

async function fetchBse() {
  const params = new URLSearchParams({
    pageno: "1",
    strCat: "-1",
    strPrevDate: istDate(3),
    strScrip: "",
    strSearch: "P",
    strToDate: istDate(0),
    strType: "C",
    subcategory: "-1",
  });
  const resp = await fetch(
    "https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w?" + params.toString(),
    {
      headers: {
        "User-Agent": UA,
        Referer: "https://www.bseindia.com/",
        Origin: "https://www.bseindia.com",
        Accept: "application/json, text/plain, */*",
      },
    }
  );
  if (!resp.ok) throw new Error("BSE API HTTP " + resp.status);
  const data = await resp.json();
  const rows = data.Table || data.table || data.Data || data.data || [];
  const pick = (r, keys) => {
    for (const k of keys) if (r[k]) return String(r[k]);
    return "";
  };
  return rows.map((r) => {
    const subject = cleanText(
      pick(r, ["HEADLINE", "NEWSSUBJECT", "SUBJECT", "Subject", "desc"]) || "Announcement"
    );
    const summary = cleanText(
      pick(r, ["DETAIL", "HEADLINE", "attchmntText", "MORE"]) || subject
    ).slice(0, 260);
    const attach = pick(r, ["ATTACHMENTNAME", "ATTACHMENT", "ATTACHMENT_NAME", "PDF_LINK"]);
    const pdfUrl = attach
      ? attach.startsWith("http")
        ? attach
        : "https://www.bseindia.com/xml-data/corpfiling/AttachLive/" + attach
      : "";
    const newsId = pick(r, ["NEWS_ID", "NEWSID", "newsid"]);
    return {
      ticker: pick(r, ["SYMBOL", "symbol"]),
      company: cleanText(pick(r, ["LONGNAME", "COMPANY", "sm_name", "company"])),
      exchange: "BSE",
      type: classify(subject, summary),
      subject,
      summary,
      pdfUrl,
      sourceUrl: newsId
        ? "https://www.bseindia.com/xml-data/corpfiling/AnnBodyNew.aspx?newsid=" + newsId
        : "https://www.bseindia.com/corporates/ann.html",
      date: pick(r, ["NEWS_DT", "NEWS_DATE", "ANNOUNCEMENT_DATE", "date"]),
    };
  });
}

// ---------- Source 4: ScanX Orders & Deals (fallback) ----------
function dedupeTag(s) {
  return (s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchScanxOrders(limit) {
  const resp = await fetch("https://scanx.trade/stock-market-news/orders-deals", {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
    cf: { cacheTtl: 180 },
  });
  if (!resp.ok) throw new Error("ScanX HTTP " + resp.status);
  const html = await resp.text();
  const items = [];
  const seen = new Set();
  const re = /<a\b[^>]*article-card[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && items.length < limit) {
    const href = (m[0].match(/href="([^"]+)"/) || [])[1];
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const chunks = m[1]
      .replace(/<[^>]+>/g, "|")
      .split("|")
      .map((c) => dedupeTag(c))
      .filter(Boolean);
    let time = "";
    const parts = [];
    for (const c of chunks) {
      if (!time && c.length < 40 && /(\bago\b|^\d{1,2}\s+[A-Za-z]{3}\b)/i.test(c)) time = c;
      else parts.push(c);
    }
    const title = parts.join(" ").trim();
    if (!title) continue;
    items.push({
      ticker: "",
      company: "",
      exchange: "ScanX",
      type: "order",
      subject: title,
      summary: "ScanX Orders & Deals coverage — poori details aur related order updates article me dekho.",
      pdfUrl: "",
      sourceUrl: href.startsWith("http") ? href : "https://scanx.trade" + href,
      date: time,
    });
  }
  return items;
}

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);
  const rawLimit = parseInt(url.searchParams.get("limit") || "40", 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 60) : 40;

  const cache = caches.default;
  const cacheKey = new Request(url.toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let items = [];
  const sourcesUsed = [];
  const tryPush = async (name, fn) => {
    try {
      const got = await fn();
      if (got && got.length) {
        items.push(...got);
        sourcesUsed.push(name);
      }
    } catch (e) {
      /* source unavailable right now — next one will try */
    }
  };

  await tryPush("NSE", fetchNseApi);
  if (!items.length) await tryPush("NSE RSS", fetchNseRss);
  await tryPush("BSE", fetchBse);
  if (items.length < 5) await tryPush("ScanX", () => fetchScanxOrders(12));

  if (!items.length) {
    return Response.json(
      { error: "Exchange feeds busy right now — please retry in a minute" },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  // Dedupe (same ticker+subject+date), then Orders first, newest first.
  const seen = new Set();
  items = items.filter((it) => {
    const k = (it.ticker + "|" + it.subject + "|" + it.date).toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  items.sort((a, b) => {
    const ao = a.type === "order" ? 0 : 1;
    const bo = b.type === "order" ? 0 : 1;
    if (ao !== bo) return ao - bo;
    return parseDate(b.date) - parseDate(a.date);
  });
  items = items.slice(0, limit);

  const out = Response.json(
    {
      source: sourcesUsed.join(" + ") || "Exchanges",
      fetchedAt: new Date().toISOString(),
      items,
    },
    {
      headers: {
        "Cache-Control": "public, max-age=300",
        "Access-Control-Allow-Origin": "*",
      },
    }
  );

  context.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}
