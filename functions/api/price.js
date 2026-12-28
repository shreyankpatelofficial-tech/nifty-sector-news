/* Live prices proxy — no API key needed.
   GET /api/price?symbols=RELIANCE,TCS,%5ENSEI   (max 30)
   GET /api/price?mode=movers                    (NSE gainers/losers/active,
                                                  fallback: 50-stock universe)
   Primary feed: Yahoo Finance chart API (free, no key) — .NS (NSE) first,
   then .BO (BSE) for BSE-only symbols. Cache: quotes 10s, movers 60s. */

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const UNIVERSE = ["RELIANCE","TCS","HDFCBANK","ICICIBANK","INFY","SBIN","ITC","HINDUNILVR","BHARTIARTL","KOTAKBANK","AXISBANK","LT","ADANIPORTS","ASIANPAINT","TITAN","ULTRACEMCO","SUNPHARMA","TATASTEEL","HINDALCO","JSWSTEEL","COALINDIA","NTPC","POWERGRID","ONGC","BPCL","IOC","GAIL","BAJFINANCE","HDFCLIFE","SBILIFE","ICICIPRULI","BAJAJFINSV","SHRIRAMFIN","TECHM","HCLTECH","WIPRO","LTIM","MARUTI","M&M","BAJAJ-AUTO","TVSMOTOR","HEROMOTOCO","EICHERMOT","TRENT","DMART","ETERNAL","INDIGO","DLF","ADANIENT","VEDL","NESTLEIND","BRITANNIA","BEL","ZYDUSLIFE","DIVISLAB"];

function istOpen() {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short", hour: "numeric", minute: "numeric", hour12: false }).formatToParts(new Date());
    const g = t => (parts.find(p => p.type === t) || {}).value || "";
    const wd = g("weekday"), hh = parseInt(g("hour"), 10) || 0, mm = parseInt(g("minute"), 10) || 0;
    if (["Sat", "Sun"].includes(wd)) return false;
    const mins = hh * 60 + mm;
    return mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
  } catch (e) { return false; }
}

async function fetchYahooMeta(ySym) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(ySym) + "?interval=1m&range=1d", {
      signal: ctrl.signal,
      headers: { "User-Agent": UA, "Accept": "application/json" }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const d = await res.json();
    const r = d && d.chart && d.chart.result && d.chart.result[0];
    return r && r.meta ? r.meta : null;
  } catch (e) { clearTimeout(timer); return null; }
}

function exchName(meta) {
  const ex = meta.exchangeName || "";
  if (ex === "NSI") return "NSE";
  if (ex === "BSA" || ex === "BSE") return "BSE";
  return ex || "";
}

function toQuote(symbol, ySym, meta) {
  const price = meta.regularMarketPrice;
  const prev = meta.previousClose != null ? meta.previousClose : meta.chartPreviousClose;
  let change = null, pct = null;
  if (price != null && prev) { change = Math.round((price - prev) * 100) / 100; pct = Math.round((change / prev) * 10000) / 100; }
  if (pct == null && meta.regularMarketChangePercent != null) pct = Math.round(meta.regularMarketChangePercent * 100) / 100;
  return {
    symbol, name: meta.longName || meta.shortName || symbol,
    yahooSymbol: ySym, price, change, changePct: pct, prevClose: prev != null ? prev : null,
    dayHigh: meta.regularMarketDayHigh != null ? meta.regularMarketDayHigh : null,
    dayLow: meta.regularMarketDayLow != null ? meta.regularMarketDayLow : null,
    volume: meta.regularMarketVolume || 0,
    week52High: meta.fiftyTwoWeekHigh != null ? meta.fiftyTwoWeekHigh : null,
    week52Low: meta.fiftyTwoWeekLow != null ? meta.fiftyTwoWeekLow : null,
    time: meta.regularMarketTime || null,
    exchange: exchName(meta), currency: meta.currency || "INR"
  };
}

async function quoteFor(raw) {
  let sym = String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!sym) return null;
  if (sym.startsWith("^")) {
    const meta = await fetchYahooMeta(sym);
    return meta ? toQuote(sym, sym, meta) : { symbol: sym, error: "not found" };
  }
  sym = sym.replace(/\.(NS|BO)$/, "");
  let meta = await fetchYahooMeta(sym + ".NS");
  if (meta) return toQuote(sym, sym + ".NS", meta);
  meta = await fetchYahooMeta(sym + ".BO");
  if (meta) return toQuote(sym, sym + ".BO", meta);
  return { symbol: sym, error: "not found" };
}

/* ---- NSE top movers (all listed stocks) with defensive field mapping ---- */
async function nseCookieJar() {
  const jar = new Map();
  for (const host of ["https://www.nseindia.com/", "https://www.nseindia.com/"]) {
    try {
      const r = await fetch(host, { headers: { "User-Agent": UA, "Accept": "text/html" }, redirect: "follow" });
      const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
      sc.forEach(c => { const kv = c.split(";")[0]; const i = kv.indexOf("="); if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); });
    } catch (e) {}
  }
  return [...jar.entries()].map(([k, v]) => k + "=" + v).join("; ");
}

function nseRowToQuote(r) {
  const sym = String(r.symbol || r.company || "").trim().toUpperCase();
  if (!sym) return null;
  const price = r.ltP != null ? r.ltP : (r.lastPrice != null ? r.lastPrice : (r.price != null ? r.price : null));
  const prev = r.prevClose != null ? r.prevClose : (r.previousClose != null ? r.previousClose : null);
  let pct = r.perChange != null ? r.perChange : (r.changePct != null ? r.changePct : null);
  if (pct == null && price != null && prev) pct = (price - prev) / prev * 100;
  let change = r.netPrice != null ? r.netPrice : null;
  if (change == null && price != null && prev) change = price - prev;
  const vol = r.tradeVol != null ? r.tradeVol : (r.totalTradedVolume != null ? r.totalTradedVolume : (r.volume != null ? r.volume : 0));
  return {
    symbol: sym, name: r.companyName || sym, yahooSymbol: sym + ".NS",
    price, change: change != null ? Math.round(change * 100) / 100 : null,
    changePct: pct != null ? Math.round(pct * 100) / 100 : null,
    prevClose: prev, dayHigh: r.highPrice != null ? r.highPrice : (r.dayHigh != null ? r.dayHigh : null),
    dayLow: r.lowPrice != null ? r.lowPrice : (r.dayLow != null ? r.dayLow : null),
    volume: vol || 0, exchange: "NSE", currency: "INR"
  };
}

async function fetchNseMovers(cookie) {
  const out = {};
  const jobs = [["gainers", "gainers"], ["losers", "losers"], ["most-active-by-turnover", "active"]];
  await Promise.all(jobs.map(async ([idx, key]) => {
    try {
      const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10000);
      const r = await fetch("https://www.nseindia.com/api/live-analysis-variations?index=" + idx, {
        signal: ctrl.signal, redirect: "follow",
        headers: { "User-Agent": UA, "Accept": "application/json", "Referer": "https://www.nseindia.com/markets/live-analysis", ...(cookie ? { "Cookie": cookie } : {}) }
      });
      clearTimeout(t);
      if (!r.ok) return;
      const d = await r.json();
      const arr = (d && (d.data || d)) || [];
      if (Array.isArray(arr)) out[key] = arr.map(nseRowToQuote).filter(q => q && q.price != null);
    } catch (e) {}
  }));
  return out;
}

async function buildMovers() {
  // Try official NSE all-market movers first (works from Cloudflare IPs).
  try {
    const cookie = await nseCookieJar();
    const m = await fetchNseMovers(cookie);
    if (m.gainers && m.gainers.length >= 3 && m.losers && m.losers.length >= 3) {
      return { source: "NSE (live-analysis) + Yahoo Finance", gainers: m.gainers.slice(0, 10), losers: m.losers.slice(0, 10), active: (m.active || []).slice(0, 10) };
    }
  } catch (e) {}
  // Fallback: compute from 54-stock universe via Yahoo.
  const quotes = await Promise.all(UNIVERSE.map(quoteFor));
  const ok = quotes.filter(q => q && !q.error && q.price != null && q.changePct != null);
  const byPctDesc = [...ok].sort((a, b) => b.changePct - a.changePct);
  const byVol = [...ok].sort((a, b) => (b.volume || 0) - (a.volume || 0));
  return {
    source: "Yahoo Finance (popular 54 stocks universe)",
    gainers: byPctDesc.slice(0, 10),
    losers: [...byPctDesc].reverse().slice(0, 10),
    active: byVol.slice(0, 10)
  };
}

function jsonRes(obj, ttl) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=" + ttl + ", s-maxage=" + ttl }
  });
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const mode = url.searchParams.get("mode") || "";
  // Edge cache (Cloudflare) — movers 60s, quotes handled by Cache-Control 10s.
  try {
    if (mode === "movers" && context.caches) {
      const hit = await context.caches.default.match(context.request);
      if (hit) return hit;
    }
  } catch (e) {}

  if (mode === "movers") {
    const data = await buildMovers();
    const payload = { source: data.source, marketOpen: istOpen(), fetchedAt: new Date().toISOString(), ...data };
    const res = jsonRes(payload, 60);
    try { if (context.caches) { const c = res.clone(); c.headers.set("Cache-Control", "public, max-age=60, s-maxage=60"); context.waitUntil(context.caches.default.put(context.request, c)); } } catch (e) {}
    return res;
  }

  const raw = url.searchParams.get("symbols") || "";
  const symbols = raw.split(",").map(s => s.trim()).filter(Boolean).slice(0, 30);
  if (!symbols.length) {
    return new Response(JSON.stringify({ error: "pass ?symbols=RELIANCE,TCS or ?mode=movers", items: [] }), { status: 400, headers: { "Content-Type": "application/json" } });
  }
  const items = await Promise.all(symbols.map(quoteFor));
  const clean = items.filter(Boolean);
  const okCount = clean.filter(i => !i.error).length;
  const payload = { source: "Yahoo Finance (NSE/BSE live feed)", marketOpen: istOpen(), fetchedAt: new Date().toISOString(), items: clean };
  return new Response(JSON.stringify(payload), {
    status: okCount ? 200 : 502,
    headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=10, s-maxage=10" }
  });
}
