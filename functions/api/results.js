/**
 * Cloudflare Pages Function — GET /api/results?days=<n>
 *
 * Upcoming board meetings / results calendar from NSE:
 *   GET https://www.nseindia.com/api/corporate-board-meetings
 *       ?index=equities&from_date=DD-MM-YYYY&to_date=DD-MM-YYYY
 * (date range filters on the MEETING date, so future ranges give the
 *  upcoming calendar — the same endpoint the NSE board-meetings page uses.
 *  No API key; browser User-Agent + best-effort cookie handshake.)
 *
 * Fallback: ScanX quarterly-results page (headlines that mention a
 * future results date).
 *
 * Response: { source, fetchedAt, range, items: [{ticker, company, date,
 *             dateDisplay, purpose, isResult, pdfUrl, sourceUrl}] }
 * Edge-cached 1 hour (the calendar changes slowly). `days` default 35, max 92.
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};
const pad = (n) => String(n).padStart(2, "0");

function istDash(offsetDays) {
  const d = new Date(Date.now() - offsetDays * 864e5);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
  const [y, mo, dd] = parts.split("-");
  return dd + "-" + mo + "-" + y;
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

// "30-Jan-2027" / "2027-01-30" / "30-01-2027" / "Jan 30, 2027" -> "2027-01-30"
function toISODate(s) {
  if (!s) return "";
  s = String(s).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] + "-" + m[2] + "-" + m[3];
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) return m[3] + "-" + pad(m[2]) + "-" + pad(m[1]);
  m = s.match(/^(\d{1,2})[- ]([A-Za-z]{3,9})[- ,]+(\d{4})/);
  if (m) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mon !== undefined) return m[3] + "-" + pad(mon + 1) + "-" + pad(m[1]);
  }
  m = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon !== undefined) return m[3] + "-" + pad(mon + 1) + "-" + pad(m[2]);
  }
  return "";
}

function pick(obj, keys) {
  for (const k of keys) if (obj && obj[k]) return String(obj[k]);
  return "";
}

function purposeFrom(desc, purposeRaw) {
  const d = cleanText(desc || "");
  // Sentence that mentions financial results is the most useful purpose line.
  const sentences = d.split(/(?<=\.)\s+/).filter(Boolean);
  const hit = sentences.find((s) => /financial results|quarterly|half-year/i.test(s));
  if (hit) return hit.slice(0, 200);
  const p = cleanText(purposeRaw || "");
  if (p && p.length <= 200) return p;
  return d.slice(0, 200);
}

function normalizeRows(rows) {
  const byKey = new Map();
  for (const r of rows || []) {
    const ticker = pick(r, ["bm_symbol", "symbol", "ticker"]);
    const company = cleanText(pick(r, ["sm_name", "company", "cmName", "name"]));
    const dateRaw = pick(r, ["bm_date", "meetingDate", "meeting_date", "bmDate"]);
    const iso = toISODate(dateRaw);
    if (!iso || !company) continue;

    const desc = pick(r, ["bm_desc", "description", "desc"]);
    const purpose = purposeFrom(desc, pick(r, ["bm_purpose", "purpose"]));
    const isResult = /financial results|quarterly results|half-year|half year|annual financial/i.test(
      purpose + " " + desc
    );

    let pdfUrl = pick(r, ["attachment", "attchmntFile", "attachmentUrl", "attFilePath"]);
    if (pdfUrl) {
      if (pdfUrl.startsWith("/")) pdfUrl = "https://www.nseindia.in" + pdfUrl;
      else if (!pdfUrl.startsWith("http") && /\.pdf($|\?)/i.test(pdfUrl))
        pdfUrl = "https://nsearchives.nseindia.in/corporate/" + pdfUrl;
      else if (!pdfUrl.startsWith("http")) pdfUrl = "";
    }

    const item = {
      ticker,
      company,
      date: iso,
      dateDisplay: dateRaw,
      purpose: purpose || "Board meeting",
      isResult,
      pdfUrl,
      sourceUrl: ticker
        ? "https://www.nseindia.com/companies-listing/corporate-filings-board-meetings?symbol=" +
          encodeURIComponent(ticker)
        : "https://www.nseindia.com/companies-listing/corporate-filings-board-meetings",
    };

    const key = (ticker || company) + "|" + iso;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
    } else {
      // Keep the richer purpose / pdf when merging duplicate rows.
      if (item.isResult && !prev.isResult) { prev.isResult = true; prev.purpose = item.purpose; }
      if (!prev.pdfUrl && item.pdfUrl) prev.pdfUrl = item.pdfUrl;
      if (item.purpose.length > prev.purpose.length && /financial results/i.test(item.purpose))
        prev.purpose = item.purpose;
    }
  }
  return [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// ---------- Primary: NSE corporate-board-meetings ----------
async function fetchNseBoard(fromDate, toDate) {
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
    /* best effort */
  }

  const qs =
    "?index=equities&from_date=" + fromDate + "&to_date=" + toDate;
  const urls = [
    "https://www.nseindia.com/api/corporate-board-meetings" + qs,
    "https://www.nseindia.in/api/corporate-board-meetings" + qs,
  ];

  let lastError = null;
  for (const u of urls) {
    try {
      const resp = await fetch(u, {
        headers: {
          "User-Agent": UA,
          Referer: "https://www.nseindia.com/companies-listing/corporate-filings-board-meetings",
          Accept: "application/json, text/plain, */*",
          ...(cookie ? { Cookie: cookie } : {}),
        },
      });
      if (!resp.ok) {
        lastError = new Error("NSE board meetings HTTP " + resp.status);
        continue;
      }
      const data = await resp.json();
      const rows = Array.isArray(data) ? data : data.data || data.Data || [];
      const items = normalizeRows(rows);
      if (items.length) return items;
      lastError = new Error("NSE board meetings empty");
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("NSE board meetings unavailable");
}

// ---------- Fallback: ScanX quarterly-results headlines with future dates ----------
async function fetchScanxResults() {
  const resp = await fetch("https://scanx.trade/stock-market-news/events/quarterly-results", {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
    cf: { cacheTtl: 600 },
  });
  if (!resp.ok) throw new Error("ScanX HTTP " + resp.status);
  const html = await resp.text();

  const todayISO = toISODate(istDash(0).split("-").reverse().join("-")) || istDash(0);
  const items = [];
  const seen = new Set();
  const re = /<a\b[^>]*article-card[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  const dateRe =
    /(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})|(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})/i;
  while ((m = re.exec(html)) && items.length < 30) {
    const href = (m[0].match(/href="([^"]+)"/) || [])[1];
    if (!href || seen.has(href)) continue;
    const text = cleanText(m[1].replace(/<[^>]+>/g, " "));
    const dm = text.match(dateRe);
    if (!dm) continue;
    const iso = dm[1]
      ? toISODate(dm[1] + "-" + dm[2] + "-" + dm[3])
      : toISODate(dm[5] + "-" + dm[4] + "-" + dm[6]);
    if (!iso || iso < todayISO) continue;
    seen.add(href);
    const company = text.split(/[:\-–]/)[0].trim().slice(0, 70);
    items.push({
      ticker: "",
      company,
      date: iso,
      dateDisplay: dm[0],
      purpose: text.slice(0, 200),
      isResult: /result/i.test(text),
      pdfUrl: "",
      sourceUrl: href.startsWith("http") ? href : "https://scanx.trade" + href,
    });
  }
  return items.sort((a, b) => a.date.localeCompare(b.date));
}

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);

  const rawDays = parseInt(url.searchParams.get("days") || "35", 10);
  const days = Number.isFinite(rawDays) ? Math.min(Math.max(rawDays, 1), 92) : 35;
  const fromDate = istDash(0);
  const toDate = istDash(-days);

  const cache = caches.default;
  const cacheKey = new Request(url.toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let items = [];
  let sourceName = "";
  try {
    items = await fetchNseBoard(fromDate, toDate);
    sourceName = "NSE board-meeting calendar";
  } catch (e) {
    try {
      items = await fetchScanxResults();
      sourceName = "ScanX quarterly results (fallback)";
    } catch (e2) {
      return Response.json(
        { error: "Results calendar not available right now — please retry in a few minutes" },
        { status: 502, headers: { "Cache-Control": "no-store" } }
      );
    }
  }

  const out = Response.json(
    {
      source: sourceName,
      range: { from: fromDate, to: toDate },
      fetchedAt: new Date().toISOString(),
      items,
    },
    {
      headers: {
        "Cache-Control": "public, max-age=3600",
        "Access-Control-Allow-Origin": "*",
      },
    }
  );

  context.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}
