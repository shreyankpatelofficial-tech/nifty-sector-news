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

async function fetchYahooChart(ySym) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(ySym) + "?interval=15m&range=5d", {
      signal: ctrl.signal,
      headers: { "User-Agent": UA, "Accept": "application/json" }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const d = await res.json();
    const r = d && d.chart && d.chart.result && d.chart.result[0];
    if (!r || !r.meta) return null;
    const ts = r.timestamp || [];
    const q = ((r.indicators || {}).quote || [{}])[0] || {};
    const closes = q.close || [];
    const vols = q.volume || [];
    const dayMap = new Map();
    let lastKey = null;
    for (let i = 0; i < ts.length && i < closes.length; i++) {
      const c = closes[i];
      if (c == null) continue;
      const k = Math.floor((ts[i] + 19800) / 86400); // IST epoch-day bucket
      let e = dayMap.get(k);
      if (!e) { e = { last: c, vol: 0 }; dayMap.set(k, e); }
      e.last = c;
      e.vol += vols[i] || 0;
      lastKey = k;
    }
    const daily = [...dayMap.values()];
    const pts = [];
    for (let i = 0; i < ts.length && i < closes.length; i++) {
      if (closes[i] != null && Math.floor((ts[i] + 19800) / 86400) === lastKey) pts.push(closes[i]);
    }
    let spark = pts;
    if (pts.length > 48) {
      const step = Math.ceil(pts.length / 48);
      spark = pts.filter((_, i) => i % step === 0).slice(0, 48);
      if (spark.length && spark[spark.length - 1] !== pts[pts.length - 1]) spark.push(pts[pts.length - 1]);
    }
    return {
      meta: r.meta,
      spark: spark.map(v => Math.round(v * 100) / 100),
      dailyCloses: daily.map(x => x.last),
      dailyVols: daily.map(x => x.vol)
    };
  } catch (e) { clearTimeout(timer); return null; }
}

function exchName(meta) {
  const ex = meta.exchangeName || "";
  if (ex === "NSI") return "NSE";
  if (ex === "BSA" || ex === "BSE") return "BSE";
  return ex || "";
}

function toQuote(symbol, ySym, ch) {
  const meta = ch.meta;
  const price = meta.regularMarketPrice;
  const prev = meta.previousClose != null ? meta.previousClose : meta.chartPreviousClose;
  let change = null, pct = null;
  if (price != null && prev) { change = Math.round((price - prev) * 100) / 100; pct = Math.round((change / prev) * 10000) / 100; }
  if (pct == null && meta.regularMarketChangePercent != null) pct = Math.round(meta.regularMarketChangePercent * 100) / 100;
  const dc = ch.dailyCloses || [], dv = ch.dailyVols || [];
  let streakDown = 0, streakUp = 0, dir = 0;
  for (let i = dc.length - 1; i > 0; i--) {
    const diff = dc[i] - dc[i - 1];
    if (diff < 0) { if (dir === 1) break; dir = -1; streakDown++; }
    else if (diff > 0) { if (dir === -1) break; dir = 1; streakUp++; }
    else break;
  }
  let change5 = null;
  if (price != null && dc.length >= 2 && dc[0] > 0) change5 = Math.round((price / dc[0] - 1) * 10000) / 100;
  let volRatio = null;
  if (dv.length >= 3) {
    const prevs = dv.slice(0, -1);
    const avg = prevs.reduce((a, b) => a + b, 0) / prevs.length;
    const todayVol = meta.regularMarketVolume || dv[dv.length - 1];
    if (avg > 0 && todayVol) volRatio = Math.round((todayVol / avg) * 100) / 100;
  }
  return {
    symbol, name: meta.longName || meta.shortName || symbol,
    yahooSymbol: ySym, price, change, changePct: pct, prevClose: prev != null ? prev : null,
    dayHigh: meta.regularMarketDayHigh != null ? meta.regularMarketDayHigh : null,
    dayLow: meta.regularMarketDayLow != null ? meta.regularMarketDayLow : null,
    volume: meta.regularMarketVolume || 0,
    week52High: meta.fiftyTwoWeekHigh != null ? meta.fiftyTwoWeekHigh : null,
    week52Low: meta.fiftyTwoWeekLow != null ? meta.fiftyTwoWeekLow : null,
    time: meta.regularMarketTime || null,
    exchange: exchName(meta), currency: meta.currency || "INR",
    spark: ch.spark || [],
    closes5: dc.slice(-5).map(v => Math.round(v * 100) / 100),
    change5dPct: change5, streakDown, streakUp, volRatio
  };
}

const SYM_ALIAS = { "NIFTY": "^NSEI", "NIFTY50": "^NSEI", "BANKNIFTY": "^NSEBANK", "SENSEX": "^BSESN", "INDIAVIX": "^INDIAVIX" };
function normSym(raw) {
  let x = String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  if (SYM_ALIAS[x]) return SYM_ALIAS[x];
  return x.replace(/\.(NS|BO)$/, "");
}

async function quoteFor(raw) {
  let sym = normSym(raw);
  if (!sym) return null;
  if (sym.startsWith("^")) {
    const ch = await fetchYahooChart(sym);
    return ch ? toQuote(sym, sym, ch) : { symbol: sym, error: "not found" };
  }
  let ch = await fetchYahooChart(sym + ".NS");
  if (ch) return toQuote(sym, sym + ".NS", ch);
  ch = await fetchYahooChart(sym + ".BO");
  if (ch) return toQuote(sym, sym + ".BO", ch);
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
  ok.forEach(q => { delete q.spark; }); // movers payload halka rakho
  const byPctDesc = [...ok].sort((a, b) => b.changePct - a.changePct);
  const byVol = [...ok].sort((a, b) => (b.volume || 0) - (a.volume || 0));
  return {
    source: "Yahoo Finance (popular 54 stocks universe)",
    gainers: byPctDesc.slice(0, 10),
    losers: [...byPctDesc].reverse().slice(0, 10),
    active: byVol.slice(0, 10)
  };
}


/* ---- Trend Detector (Gann: trend + volume rules ka modern score) ---- */
async function fetchDailyChart(ySym) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(ySym) + "?interval=1d&range=2y", {
      signal: ctrl.signal,
      headers: { "User-Agent": UA, "Accept": "application/json" }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const d = await res.json();
    const r = d && d.chart && d.chart.result && d.chart.result[0];
    if (!r || !r.meta) return null;
    const ts = r.timestamp || [];
    const q = ((r.indicators || {}).quote || [{}])[0] || {};
    const rows = [];
    for (let i = 0; i < ts.length; i++) {
      const c = q.close && q.close[i];
      if (c == null) continue;
      rows.push({ ts: ts[i], close: c, high: q.high && q.high[i] != null ? q.high[i] : c, low: q.low && q.low[i] != null ? q.low[i] : c, vol: (q.volume && q.volume[i]) || 0 });
    }
    return rows.length >= 60 ? { meta: r.meta, rows } : null;
  } catch (e) { clearTimeout(timer); return null; }
}

function fmtDay(ts) {
  const iso = new Date((ts + 19800) * 1000).toISOString().slice(0, 10);
  const mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return iso.slice(8, 10) + " " + (mon[parseInt(iso.slice(5, 7), 10) - 1] || "") + " " + iso.slice(0, 4);
}

async function buildTrend(rawSym) {
  let sym = normSym(rawSym);
  if (!sym) return null;
  let pack = null, yUsed = sym;
  if (sym.startsWith("^")) {
    pack = await fetchDailyChart(sym);
  } else {
    pack = await fetchDailyChart(sym + ".NS");
    if (pack) yUsed = sym + ".NS";
    else { pack = await fetchDailyChart(sym + ".BO"); if (pack) yUsed = sym + ".BO"; }
  }
  if (!pack) return null;
  const meta = pack.meta, rows = pack.rows, n = rows.length;
  const closes = rows.map(r => r.close);
  const price = meta.regularMarketPrice != null ? meta.regularMarketPrice : closes[n - 1];
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const dma50 = n >= 50 ? avg(closes.slice(-50)) : null;
  const dma200 = n >= 200 ? avg(closes.slice(-200)) : null;
  const w52 = rows.slice(-252);
  const high52 = Math.max(...w52.map(r => r.high));
  const low52 = Math.min(...w52.map(r => r.low));
  const pos52 = high52 > low52 ? (price - low52) / (high52 - low52) * 100 : null;
  const chg = (back) => (n > back && closes[n - 1 - back] > 0) ? Math.round((price / closes[n - 1 - back] - 1) * 10000) / 100 : null;
  const dist200 = dma200 ? Math.round((price / dma200 - 1) * 10000) / 100 : null;
  const dist50 = dma50 ? Math.round((price / dma50 - 1) * 10000) / 100 : null;
  let volRatio20 = null;
  if (n >= 21) {
    const prevV = rows.slice(-21, -1).map(r => r.vol);
    const av = avg(prevV);
    const todayVol = meta.regularMarketVolume || rows[n - 1].vol;
    if (av > 0 && todayVol) volRatio20 = Math.round((todayVol / av) * 100) / 100;
  }
  // Swing pivots (5-bar), supports/resistances nearest to price.
  const pivHi = [], pivLo = [];
  for (let i = 2; i < n - 2; i++) {
    const h = rows[i].high, l = rows[i].low;
    let isH = true, isL = true;
    for (let k = i - 2; k <= i + 2; k++) {
      if (k === i) continue;
      if (rows[k].high > h) isH = false;
      if (rows[k].low < l) isL = false;
    }
    if (isH) pivHi.push({ price: Math.round(h * 100) / 100, date: fmtDay(rows[i].ts) });
    if (isL) pivLo.push({ price: Math.round(l * 100) / 100, date: fmtDay(rows[i].ts) });
  }
  const supports = pivLo.filter(p => p.price < price).sort((a, b) => b.price - a.price).slice(0, 3);
  const resistances = pivHi.filter(p => p.price > price).sort((a, b) => a.price - b.price).slice(0, 3);
  if (dma200 && !supports.length) supports.push({ price: Math.round(dma200 * 100) / 100, date: "200 DMA" });
  if (!resistances.length && high52 > price) resistances.push({ price: Math.round(high52 * 100) / 100, date: "52W High" });
  // Trend score 0-100 (heuristic from Gann trend rules, documented in UI).
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  let score = 50;
  if (dist200 != null) score += clamp(dist200, -6, 6) * 2.2;
  if (dist50 != null) score += clamp(dist50, -4, 4) * 2.5;
  if (dma50 && dma200) score += clamp((dma50 / dma200 - 1) * 100, -3, 3) * 2.5;
  if (pos52 != null) score += (pos52 - 50) * 0.35;
  const c5 = chg(5);
  if (c5 != null) score += clamp(c5, -4, 4) * 1.8;
  if (n >= 11) {
    const prev10 = closes.slice(-11, -1);
    if (price > Math.max(...prev10)) score += 6;
    else if (price < Math.min(...prev10)) score -= 6;
  }
  const chgToday = meta.regularMarketChangePercent;
  if (volRatio20 != null && volRatio20 >= 1.3 && chgToday != null) score += (chgToday >= 0 ? 4 : -4);
  score = Math.round(clamp(score, 0, 100));
  const label = score >= 75 ? "Strong Uptrend" : score >= 60 ? "Uptrend" : score >= 45 ? "Sideways / Neutral" : score >= 30 ? "Downtrend" : "Strong Downtrend";
  // dma50 series aligned with last-120 closes slice.
  const dma50Series = [];
  const start120 = Math.max(0, n - 120);
  for (let i = start120; i < n; i++) {
    dma50Series.push(i >= 49 ? Math.round(avg(closes.slice(i - 49, i + 1)) * 100) / 100 : null);
  }
  return {
    symbol: sym, yahooSymbol: yUsed,
    name: meta.longName || meta.shortName || sym,
    exchange: exchName(meta),
    price: Math.round(price * 100) / 100,
    changePct: chgToday != null ? Math.round(chgToday * 100) / 100 : null,
    dma50: dma50 ? Math.round(dma50 * 100) / 100 : null,
    dma200: dma200 ? Math.round(dma200 * 100) / 100 : null,
    dist50, dist200,
    high52: Math.round(high52 * 100) / 100,
    low52: Math.round(low52 * 100) / 100,
    pos52: pos52 != null ? Math.round(pos52 * 10) / 10 : null,
    change5dPct: c5, change20dPct: chg(20), volRatio20,
    score, label, supports, resistances,
    closes120: closes.slice(-120).map(v => Math.round(v * 100) / 100),
    dma50Series
  };
}


/* ---- Order Flow proxy (Yahoo 15m candles se estimated Delta/CVD/VWAP/POC) ---- */
async function fetchFull15m(ySym) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(ySym) + "?interval=15m&range=5d", {
      signal: ctrl.signal,
      headers: { "User-Agent": UA, "Accept": "application/json" }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const d = await res.json();
    const r = d && d.chart && d.chart.result && d.chart.result[0];
    if (!r || !r.meta) return null;
    const ts = r.timestamp || [];
    const q = ((r.indicators || {}).quote || [{}])[0] || {};
    const rows = [];
    for (let i = 0; i < ts.length; i++) {
      const c = q.close && q.close[i];
      if (c == null) continue;
      rows.push({
        ts: ts[i], c: c,
        o: q.open && q.open[i] != null ? q.open[i] : c,
        h: q.high && q.high[i] != null ? q.high[i] : c,
        l: q.low && q.low[i] != null ? q.low[i] : c,
        v: (q.volume && q.volume[i]) || 0
      });
    }
    return rows.length >= 5 ? { meta: r.meta, rows } : null;
  } catch (e) { clearTimeout(timer); return null; }
}

async function buildOrderFlow(rawSym) {
  let sym = normSym(rawSym);
  if (!sym) return null;
  let pack = null, yUsed = sym;
  if (sym.startsWith("^")) {
    pack = await fetchFull15m(sym);
  } else {
    pack = await fetchFull15m(sym + ".NS");
    if (pack) yUsed = sym + ".NS";
    else { pack = await fetchFull15m(sym + ".BO"); if (pack) yUsed = sym + ".BO"; }
  }
  if (!pack) return null;
  const meta = pack.meta;
  const price = meta.regularMarketPrice != null ? meta.regularMarketPrice : pack.rows[pack.rows.length - 1].c;
  const r2 = (x) => Math.round(x * 100) / 100;
  // Last IST day candles
  const lastKey = Math.floor((pack.rows[pack.rows.length - 1].ts + 19800) / 86400);
  const day = pack.rows.filter(x => Math.floor((x.ts + 19800) / 86400) === lastKey);
  while (day.length && !day[day.length - 1].v) day.pop();
  const totalVol = day.reduce((a, x) => a + x.v, 0);
  const base = {
    symbol: sym, yahooSymbol: yUsed,
    name: meta.longName || meta.shortName || sym,
    exchange: exchName(meta),
    price: r2(price),
    changePct: meta.regularMarketChangePercent != null ? r2(meta.regularMarketChangePercent) : null,
    prevClose: meta.chartPreviousClose != null ? r2(meta.chartPreviousClose) : null,
    source: "Yahoo 15-min candles se estimated pressure (proxy) — asli tick footprint nahi"
  };
  if (!day.length || totalVol <= 0) return { ...base, noVolume: true };
  let buyVol = 0, sellVol = 0, cvd = 0, pvSum = 0;
  const candles = day.map((x, i) => {
    let sign = x.c >= x.o ? 1 : -1;
    if (x.c === x.o && i > 0) sign = x.c >= day[i - 1].c ? 1 : -1;
    const dlt = sign * x.v;
    if (sign > 0) buyVol += x.v; else sellVol += x.v;
    cvd += dlt;
    pvSum += ((x.h + x.l + x.c) / 3) * x.v;
    const tIso = new Date((x.ts + 19800) * 1000).toISOString().slice(11, 16);
    return { t: tIso, c: r2(x.c), v: x.v, d: dlt, cvd: cvd };
  });
  const delta = buyVol - sellVol;
  const deltaPct = r2(delta / totalVol * 100);
  const vwap = pvSum > 0 ? r2(pvSum / totalVol) : null;
  const dayHigh = r2(Math.max(...day.map(x => x.h)));
  const dayLow = r2(Math.min(...day.map(x => x.l)));
  // Volume profile: 12 buckets across day range, volume by candle close
  const profile = [];
  if (dayHigh > dayLow) {
    const w = (dayHigh - dayLow) / 12;
    const buckets = new Array(12).fill(0);
    day.forEach(x => {
      let idx = Math.floor((x.c - dayLow) / w);
      if (idx < 0) idx = 0; if (idx > 11) idx = 11;
      buckets[idx] += x.v;
    });
    let pocIdx = 0;
    buckets.forEach((b, i) => { if (b > buckets[pocIdx]) pocIdx = i; });
    for (let i = 0; i < 12; i++) {
      profile.push({ price: r2(dayLow + w * (i + 0.5)), vol: buckets[i], pct: r2(buckets[i] / totalVol * 100), poc: i === pocIdx });
    }
  }
  const poc = profile.length ? profile.find(p => p.poc) : null;
  const avgVol = totalVol / candles.length;
  const lastVolRatio = avgVol > 0 ? r2((candles[candles.length - 1].v || 0) / avgVol) : null;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const score = Math.round(clamp(50 + deltaPct * 1.1, 0, 100));
  const label = score >= 72 ? "Strong Buying Pressure" : score >= 58 ? "Buying Pressure" : score >= 43 ? "Neutral / Balance" : score >= 30 ? "Selling Pressure" : "Strong Selling Pressure";
  return {
    ...base, noVolume: false,
    totalVol, buyVol, sellVol, delta, deltaPct,
    buyPct: r2(buyVol / totalVol * 100), sellPct: r2(sellVol / totalVol * 100),
    vwap, priceVsVwapPct: vwap ? r2((price / vwap - 1) * 100) : null,
    dayHigh, dayLow, pocPrice: poc ? poc.price : null, pocPct: poc ? poc.pct : null,
    lastVolRatio, score, label, candles, profile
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

  if (mode === "orderflow") {
    const data = await buildOrderFlow(url.searchParams.get("symbol") || "");
    if (!data) {
      return new Response(JSON.stringify({ error: "order flow data not found for symbol" }), { status: 502, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
    }
    return new Response(JSON.stringify({ fetchedAt: new Date().toISOString(), ...data }), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=120, s-maxage=120" }
    });
  }

  if (mode === "trend") {
    const data = await buildTrend(url.searchParams.get("symbol") || "");
    if (!data) {
      return new Response(JSON.stringify({ error: "trend data not found for symbol" }), { status: 502, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
    }
    return new Response(JSON.stringify({ source: "Yahoo Finance (daily trend, Gann rules score)", fetchedAt: new Date().toISOString(), ...data }), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=900, s-maxage=900" }
    });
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
