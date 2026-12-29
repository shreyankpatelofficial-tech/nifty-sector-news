/**
 * Cloudflare Pages Function — GET /api/orders
 *
 * Latest company announcements from the exchanges, orders first.
 * Params:
 *   limit      max items to return (default 40, max 200)
 *   type=order only "orders received / contract" filings
 *   from_date/to_date  DD-MM-YYYY range (default: last 7 days, IST)
 *
 * Sources, in order:
 *   1. NSE corporate-announcements JSON API (cookie handshake, date range)
 *   2. NSE official announcements RSS (fallback, latest only)
 *   3. BSE announcements API (best effort — often bot-blocked, ignored if so)
 *   4. Dhan ScanX "Orders & Deals" news (fallback so the page never blanks)
 *
 * For the top order filings the function also tries to extract the order
 * value/details from the announcement PDF text (bounded, best effort) and
 * returns it as `detail`. Edge-cached 5 minutes. No API key needed.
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

// IST date helpers (DDMMYYYY for BSE, DD-MM-YYYY for NSE)
function istParts(offsetDays) {
  const d = new Date(Date.now() - offsetDays * 864e5);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
  return parts.split("-"); // [YYYY, MM, DD]
}
function istDMY(offsetDays) {
  const [y, mo, dd] = istParts(offsetDays);
  return dd + mo + y;
}
function istDash(offsetDays) {
  const [y, mo, dd] = istParts(offsetDays);
  return dd + "-" + mo + "-" + y;
}

// ---------- Source 1: NSE JSON API (cookie handshake + date range) ----------
async function fetchNseApi(fromDate, toDate) {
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

  let apiUrl = "https://www.nseindia.com/api/corporate-announcements?index=equities";
  if (fromDate && toDate) apiUrl += "&from_date=" + fromDate + "&to_date=" + toDate;

  const resp = await fetch(apiUrl, {
    headers: {
      "User-Agent": UA,
      Referer: "https://www.nseindia.com/companies-listing/corporate-filings-announcements",
      Accept: "application/json, text/plain, */*",
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  if (!resp.ok) throw new Error("NSE API HTTP " + resp.status);

  const arr = await resp.json();
  if (!Array.isArray(arr)) throw new Error("NSE API bad shape");
  return arr.map((r) => {
    const subject = cleanText(r.desc || "Announcement");
    const summary = cleanText(r.attchmntText || "");
    const sym = r.symbol || "";
    return {
      ticker: sym,
      company: cleanText(r.sm_name || sym),
      exchange: "NSE",
      type: classify(subject, summary),
      subject,
      summary: summary.slice(0, 600),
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
      summary: summary.slice(0, 600),
      pdfUrl: /\.pdf($|\?)/i.test(link) ? link : "",
      sourceUrl: link || "https://www.nseindia.com/companies-listing/corporate-filings-announcements",
      date: tag("pubDate"),
    };
  });
}

// ---------- Source 3: BSE announcements API (best effort) ----------
async function fetchBse(fromDash, toDash) {
  const params = new URLSearchParams({
    pageno: "1",
    strCat: "-1",
    strPrevDate: (fromDash || istDash(3)).replace(/-/g, ""),
    strScrip: "",
    strSearch: "P",
    strToDate: (toDash || istDash(0)).replace(/-/g, ""),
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
    ).slice(0, 600);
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
      summary: "ScanX Orders & Deals coverage — poori details article me dekho.",
      pdfUrl: "",
      sourceUrl: href.startsWith("http") ? href : "https://scanx.trade" + href,
      date: time,
    });
  }
  return items;
}

// ---------- PDF order-detail extraction (best effort, bounded) ----------
function bytesToLatin1(bytes) {
  let s = "";
  const CH = 8192;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return s;
}

function unescapePdfText(s) {
  return (s || "")
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\r/g, " ")
    .replace(/\\n/g, " ")
    .replace(/\\[0-7]{1,3}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function pdfRawText(buf) {
  // Lightweight on purpose: Workers free CPU is tiny (1102 errors otherwise).
  const whole = bytesToLatin1(new Uint8Array(buf));
  const streams = [...whole.matchAll(/stream\r?\n([\s\S]*?)endstream/g)];
  let out = "";
  for (const sm of streams.slice(0, 6)) {
    let txt = sm[1];
    if (txt.length <= 120000) {
      try {
        const bin = new Uint8Array(txt.length);
        for (let i = 0; i < bin.length; i++) bin[i] = txt.charCodeAt(i) & 255;
        const ds = new DecompressionStream("deflate");
        const ab = await new Response(new Blob([bin]).stream().pipeThrough(ds)).arrayBuffer();
        txt = bytesToLatin1(new Uint8Array(ab).subarray(0, 250000));
      } catch (e) {
        /* uncompressed or unsupported stream — use raw text */
      }
    } else {
      txt = txt.slice(0, 120000);
    }
    const lits = [...txt.matchAll(/\(((?:\\.|[^\\()])*)\)\s*(?:Tj|'|")/g)].map((x) => x[1]);
    const arrays = [...txt.matchAll(/\[((?:[^\[\]]|\([^)]*\))*)\]\s*TJ/g)].map((x) =>
      [...x[1].matchAll(/\(((?:\\.|[^\\()])*)\)/g)].map((y) => y[1]).join("")
    );
    out += [...lits, ...arrays].join(" ") + " ";
    if (out.length > 6000) break;
  }
  return unescapePdfText(out).slice(0, 9000);
}

async function extractOrderDetail(pdfUrl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const resp = await fetch(pdfUrl, {
      headers: { "User-Agent": UA },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return "";
    const buf = await resp.arrayBuffer();
    if (!buf || buf.byteLength > 1200000) return "";
    const text = await pdfRawText(buf);
    if (text.length < 60) return "";

    // Prefer a snippet that carries money/order facts.
    const money = text.match(
      /[^.]{0,80}(?:₹|Rs\.?\s|INR\s|USD\s)[^.]{0,180}(?:crore|lakh|million|billion|order|contract)[^.]{0,80}/i
    );
    if (money) return money[0].trim().slice(0, 340);
    const kw = text.search(/work order|purchase order|order worth|bagged|letter of intent/i);
    if (kw >= 0) {
      const start = Math.max(0, kw - 120);
      return text.slice(start, start + 340).trim();
    }
    return "";
  } catch (e) {
    clearTimeout(timer);
    return "";
  }
}

const lastGood = new Map(); // url -> last successful payload (stale fallback)

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);

  const rawLimit = parseInt(url.searchParams.get("limit") || "40", 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 40;
  const typeOnly = (url.searchParams.get("type") || "").toLowerCase() === "order";

  const dateOk = (s) => /^\d{2}-\d{2}-\d{4}$/.test(s || "");
  let fromDate = url.searchParams.get("from_date") || "";
  let toDate = url.searchParams.get("to_date") || "";
  if (!dateOk(fromDate) || !dateOk(toDate)) {
    fromDate = istDash(7);
    toDate = istDash(0);
  }

  const cache = caches.default;
  const cacheKeyStr = url.toString();
  const cacheKey = new Request(cacheKeyStr);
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

  await tryPush("NSE", () => fetchNseApi(fromDate, toDate));
  if (!items.length) await tryPush("NSE (latest)", () => fetchNseApi(null, null));
  if (!items.length) await tryPush("NSE RSS", fetchNseRss);
  if (items.length < 10) await tryPush("BSE", () => fetchBse(fromDate, toDate)); // skip BSE when NSE already gave plenty (saves time/CPU)
  if (items.length < 5) await tryPush("ScanX", () => fetchScanxOrders(12));

  if (typeOnly) items = items.filter((i) => i.type === "order");

  if (!items.length) {
    const stale = lastGood.get(cacheKeyStr);
    if (stale) {
      return Response.json(
        { ...stale, stale: true },
        { headers: { "Cache-Control": "public, max-age=60", "Access-Control-Allow-Origin": "*" } }
      );
    }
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

  // Enrich top order filings with PDF-extracted details (bounded best effort).
  let enriched = 0;
  const enrichDeadline = Date.now() + 6000;
  for (const it of items) {
    if (enriched >= 3) break;
    if (Date.now() > enrichDeadline) break;
    if (it.type !== "order" || !it.pdfUrl) continue;
    try {
      const d = await extractOrderDetail(it.pdfUrl);
      if (d) {
        it.detail = d;
        enriched++;
      }
    } catch (e) {
      /* keep summary-only */
    }
  }

  const payload = {
    source: sourcesUsed.join(" + ") || "Exchanges",
    range: { from: fromDate, to: toDate },
    fetchedAt: new Date().toISOString(),
    items,
  };
  try {
    lastGood.set(cacheKeyStr, payload);
    if (lastGood.size > 40) lastGood.delete(lastGood.keys().next().value);
  } catch (e) {}

  const out = Response.json(payload, {
    headers: {
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
    },
  });

  context.waitUntil(cache.put(cacheKey, out.clone()));
  return out;
}
