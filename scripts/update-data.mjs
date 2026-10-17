#!/usr/bin/env node
// InsiderFlow data refresh.
// Pulls SEC Form 4 filings (open-market purchases "P" and sales "S") for
// exchange-listed US stocks, joins them with daily price/volume history,
// keeps only liquid names (1M+ shares/day) and writes static JSON for the page.
//
// Zero dependencies — Node 20+ (built-in fetch + zlib).
//
// Env vars (all optional):
//   SEC_USER_AGENT  "Name email@domain" — SEC requires a descriptive UA
//   OUT_DIR         where the site data goes            (default: data)
//   STATE_FILE      persisted filing DB (gzip JSON)      (default: .cache/db.json.gz)
//   DB_URL          fallback URL to bootstrap the DB from the live site
//   WINDOW_DAYS     history kept, calendar days          (default: 92)
//   LOOKBACK_DAYS   days of SEC index rescanned when a DB exists (default: 7)
//   MIN_VOLUME      liquidity threshold, shares          (default: 1000000)
//   FULL_BACKFILL   "1" ignores any saved DB and rebuilds the whole window
//   MAX_FILINGS     cap on new filings fetched per run (testing)  (default: none)

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const UA = process.env.SEC_USER_AGENT || 'InsiderFlow Dashboard admin@insiderflow.dev';
const OUT_DIR = process.env.OUT_DIR || 'data';
const STATE_FILE = process.env.STATE_FILE || '.cache/db.json.gz';
const DB_URL = process.env.DB_URL || '';
const WINDOW_DAYS = +(process.env.WINDOW_DAYS || 92);
const LOOKBACK_DAYS = +(process.env.LOOKBACK_DAYS || 7);
const MIN_VOLUME = +(process.env.MIN_VOLUME || 1_000_000);
const PRE_VOLUME = Math.round(MIN_VOLUME * 0.3); // loose single-day pre-filter (Nasdaq screener)
const MAX_FILINGS = +(process.env.MAX_FILINGS || Infinity);
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isoDay = d => d.toISOString().slice(0, 10);

// ---------------------------------------------------------------- HTTP ----

// SEC fair-access policy: max 10 requests/second. We stay at ~8.
let secNext = 0;
async function secThrottle() {
  const now = Date.now();
  const wait = Math.max(0, secNext - now);
  secNext = Math.max(now, secNext) + 125;
  if (wait) await sleep(wait);
}

async function get(url, { headers = {}, sec = false, tries = 4, type = 'text', missing = [404] } = {}) {
  for (let i = 1; i <= tries; i++) {
    if (sec) await secThrottle();
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': sec ? UA : BROWSER_UA, 'Accept-Encoding': 'gzip, deflate', ...headers },
        signal: AbortSignal.timeout(30_000),
      });
      if (missing.includes(res.status)) return null;
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = type === 'json' ? await res.json() : type === 'buffer' ? Buffer.from(await res.arrayBuffer()) : await res.text();
      if (sec && type === 'text' && body.includes('Request Rate Threshold Exceeded')) throw new Error('SEC rate threshold');
      return body;
    } catch (e) {
      if (i === tries) throw new Error(`${url}: ${e.message}`);
      await sleep(1000 * 2 ** i);
    }
  }
}

async function pool(items, size, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

// ---------------------------------------------------------------- State ---

async function loadDb() {
  if (process.env.FULL_BACKFILL === '1' || process.env.FULL_BACKFILL === 'true') { log('FULL_BACKFILL set — ignoring saved DB'); return null; }
  const parse = buf => JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
  if (fs.existsSync(STATE_FILE)) {
    try { const db = parse(fs.readFileSync(STATE_FILE)); log(`DB loaded from ${STATE_FILE}`); return db; }
    catch (e) { log(`DB at ${STATE_FILE} unreadable: ${e.message}`); }
  }
  if (DB_URL) {
    try {
      const buf = await get(DB_URL, { type: 'buffer', tries: 2 });
      if (buf) { const db = parse(buf); log(`DB bootstrapped from ${DB_URL}`); return db; }
    } catch (e) { log(`DB bootstrap failed: ${e.message}`); }
  }
  log('No DB found — full backfill');
  return null;
}

function saveDb(db) {
  const buf = zlib.gzipSync(JSON.stringify(db));
  for (const f of [STATE_FILE, path.join(OUT_DIR, 'db.json.gz')]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, buf);
  }
}

// ------------------------------------------------------------- Universe ---

async function loadListedCompanies() {
  const j = await get('https://www.sec.gov/files/company_tickers_exchange.json', { sec: true, type: 'json' });
  const byCik = new Map();
  for (const [cik, name, ticker, exchange] of j.data) {
    if (!ticker || !exchange || /otc/i.test(exchange)) continue;
    if (!byCik.has(cik)) byCik.set(cik, { ticker: ticker.toUpperCase(), name, exchange });
  }
  log(`Listed companies: ${byCik.size}`);
  return byCik;
}

// One request returns every Nasdaq/NYSE/AMEX stock with today's volume.
// Used only as a cheap pre-filter; failure just means we check every ticker.
async function loadScreenerVolumes() {
  try {
    const j = await get('https://api.nasdaq.com/api/screener/stocks?tableonly=true&download=true', {
      type: 'json', tries: 2, headers: { Accept: 'application/json' },
    });
    const m = new Map();
    for (const r of j.data.rows) m.set(r.symbol.trim().replace(/[/^]/g, '-').toUpperCase(), +r.volume || 0);
    log(`Screener volumes: ${m.size}`);
    return m.size > 1000 ? m : null;
  } catch (e) {
    log(`Screener unavailable (${e.message}) — skipping pre-filter`);
    return null;
  }
}

// ------------------------------------------------------------ SEC index ---

function tradingDaysBack(n) {
  const days = [];
  const d = new Date();
  for (let i = 0; i < n; i++) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) days.push(new Date(d));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return days;
}

async function loadForm4Index(days) {
  const filings = new Map(); // accession -> { ciks:Set, filed }
  await pool(days, 4, async d => {
    const y = d.getUTCFullYear(), q = Math.floor(d.getUTCMonth() / 3) + 1;
    const ymd = isoDay(d).replace(/-/g, '');
    const txt = await get(`https://www.sec.gov/Archives/edgar/daily-index/${y}/QTR${q}/form.${ymd}.idx`, { sec: true, missing: [403, 404] }); // 403 = holiday / not yet published
    if (!txt) return;
    for (const line of txt.split('\n')) {
      if (!line.startsWith('4 ')) continue; // exact form "4" (not 4/A)
      const m = line.match(/\s(\d+)\s+(\d{8})\s+(edgar\/data\/\S+\/([\d-]+)\.txt)\s*$/);
      if (!m) continue;
      const [, cik, filed, file, acc] = m;
      if (!filings.has(acc)) filings.set(acc, { ciks: new Set(), filed: `${filed.slice(0, 4)}-${filed.slice(4, 6)}-${filed.slice(6)}`, file });
      filings.get(acc).ciks.add(+cik);
    }
  });
  log(`Form 4 filings in index (${days.length} trading days): ${filings.size}`);
  return filings;
}

// ----------------------------------------------------------- Form 4 XML ---

const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").trim();
function tag(block, name) {
  const m = block.match(new RegExp(`<${name}>\\s*(?:<value>([\\s\\S]*?)</value>|([^<]*))`, 'i'));
  return m ? decode(m[1] ?? m[2] ?? '') : '';
}
const truthy = v => v === '1' || /^true$/i.test(v);
const blocks = (xml, name) => xml.match(new RegExp(`<${name}>[\\s\\S]*?</${name}>`, 'gi')) || [];

function roleOf(rel) {
  const t = rel.title.toLowerCase();
  if (rel.officer || t) {
    if (/chief executive|\bceo\b/.test(t)) return 'CEO';
    if (/chief financial|\bcfo\b|principal financial/.test(t)) return 'CFO';
    if (/chief operating|\bcoo\b/.test(t)) return 'COO';
    if (/president/.test(t)) return 'President';
    if (/\bchief\b|\bc[a-z]o\b/.test(t)) return 'C-Suite';
    if (rel.officer) return 'Officer';
  }
  if (rel.director) return 'Director';
  if (rel.ten) return '10% Owner';
  return 'Other';
}

function parseForm4(raw, acc, filed) {
  const xml = (raw.match(/<ownershipDocument>[\s\S]*?<\/ownershipDocument>/i) || [])[0];
  if (!xml) return null;
  const issuer = blocks(xml, 'issuer')[0] || '';
  const issuerCik = +tag(issuer, 'issuerCik');

  const owners = blocks(xml, 'reportingOwner').map(o => ({
    name: tag(o, 'rptOwnerName'),
    director: truthy(tag(o, 'isDirector')),
    officer: truthy(tag(o, 'isOfficer')),
    ten: truthy(tag(o, 'isTenPercentOwner')),
    other: truthy(tag(o, 'isOther')),
    title: tag(o, 'officerTitle'),
  }));
  if (!owners.length) return null;
  const rel = owners.reduce((a, o) => ({
    director: a.director || o.director, officer: a.officer || o.officer, ten: a.ten || o.ten,
    other: a.other || o.other, title: a.title || o.title,
  }));
  const owner = owners[0].name + (owners.length > 1 ? ` +${owners.length - 1}` : '');
  const plan = truthy(tag(xml, 'aff10b5One')) || /10b5-1/i.test((xml.match(/<footnotes>[\s\S]*?<\/footnotes>/i) || [''])[0]);

  // Aggregate the many partial fills of one filing into one action per (code, date).
  const agg = new Map();
  for (const t of blocks(xml, 'nonDerivativeTransaction')) {
    const code = tag(t, 'transactionCode').toUpperCase();
    if (code !== 'P' && code !== 'S') continue;
    const date = tag(t, 'transactionDate').slice(0, 10);
    const sh = parseFloat(tag(t, 'transactionShares')) || 0;
    const px = parseFloat(tag(t, 'transactionPricePerShare')) || 0;
    const after = parseFloat(tag(t, 'sharesOwnedFollowingTransaction'));
    if (!sh || !/^\d{4}-\d\d-\d\d$/.test(date)) continue;
    const k = code + date;
    const a = agg.get(k) || { c: code, d: date, sh: 0, v: 0, own: null };
    a.sh += sh; a.v += sh * px;
    if (Number.isFinite(after)) a.own = after;
    agg.set(k, a);
  }
  const flags = (rel.director ? 1 : 0) | (rel.officer ? 2 : 0) | (rel.ten ? 4 : 0) | (rel.other ? 8 : 0);
  return {
    issuerCik,
    tx: [...agg.values()].map(a => ({
      cik: issuerCik, d: a.d, f: filed, c: a.c,
      sh: Math.round(a.sh), v: Math.round(a.v), px: a.sh ? +(a.v / a.sh).toFixed(4) : 0,
      own: a.own == null ? null : Math.round(a.own),
      o: owner, r: roleOf(rel), ti: rel.title, fl: flags, p: a.c === 'S' && plan ? 1 : 0, a: acc,
    })),
  };
}

// ---------------------------------------------------------------- Prices --

async function loadPrices(ticker) {
  const j = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=1y&interval=1d&events=split`, { type: 'json', tries: 3 });
  const r = j?.chart?.result?.[0];
  const q = r?.indicators?.quote?.[0];
  if (!r?.timestamp || !q) return null;
  const off = r.meta?.gmtoffset || 0;
  const bars = [];
  r.timestamp.forEach((ts, i) => {
    const [o, h, l, c, v] = [q.open[i], q.high[i], q.low[i], q.close[i], q.volume[i]];
    if ([o, h, l, c].some(x => x == null)) return;
    const r4 = x => +x.toFixed(x < 1 ? 4 : 2);
    bars.push([isoDay(new Date((ts + off) * 1000)), r4(o), r4(h), r4(l), r4(c), v || 0]);
  });
  return bars.length > 1 ? { bars, name: r.meta?.longName || r.meta?.shortName } : null;
}

// ------------------------------------------------------------------ Main --

async function main() {
  const t0 = Date.now();
  fs.mkdirSync(path.join(OUT_DIR, 'prices'), { recursive: true });

  let db = await loadDb();
  const backfill = !db;
  db ||= { v: 1, seen: {}, tx: [] };

  const [listed, screener] = await Promise.all([loadListedCompanies(), loadScreenerVolumes()]);
  const days = tradingDaysBack(backfill ? WINDOW_DAYS : LOOKBACK_DAYS);
  const index = await loadForm4Index(days);

  // Decide which filings are worth downloading.
  const todo = [];
  let skippedIlliquid = 0;
  for (const [acc, f] of index) {
    if (db.seen[acc]) continue;
    const issuers = [...f.ciks].filter(c => listed.has(c));
    if (!issuers.length) { db.seen[acc] = f.filed; continue; } // no exchange-listed issuer
    if (screener && issuers.every(c => (screener.get(listed.get(c).ticker) ?? Infinity) < PRE_VOLUME)) { skippedIlliquid++; continue; }
    todo.push([acc, f]);
  }
  todo.sort((a, b) => b[1].filed.localeCompare(a[1].filed));
  if (todo.length > MAX_FILINGS) todo.length = MAX_FILINGS;
  log(`New filings to fetch: ${todo.length} (skipped ${skippedIlliquid} illiquid)`);

  let done = 0, failed = 0, added = 0;
  await pool(todo, 8, async ([acc, f]) => {
    try {
      const raw = await get(`https://www.sec.gov/Archives/${f.file}`, { sec: true });
      const parsed = raw && parseForm4(raw, acc, f.filed);
      if (parsed) { db.tx.push(...parsed.tx); added += parsed.tx.length; }
      db.seen[acc] = f.filed;
    } catch (e) { failed++; if (failed <= 10) log(`  fail ${acc}: ${e.message}`); }
    if (++done % 500 === 0) log(`  ${done}/${todo.length} filings, ${added} P/S actions`);
  });
  log(`Fetched ${done - failed} filings (${failed} failed), +${added} purchase/sale actions`);

  // Prune to the rolling window.
  const cutoff = isoDay(new Date(Date.now() - (WINDOW_DAYS + 5) * 864e5));
  db.tx = db.tx.filter(t => t.d >= cutoff);
  for (const [k, d] of Object.entries(db.seen)) if (d < cutoff) delete db.seen[k];
  db.updated = new Date().toISOString();
  saveDb(db);

  // Price + liquidity for every issuer with insider purchases/sales in the window.
  const ciks = [...new Set(db.tx.map(t => t.cik))].filter(c => listed.has(c));
  const candidates = ciks.filter(c => !screener || (screener.get(listed.get(c).ticker) ?? Infinity) >= PRE_VOLUME);
  log(`Issuers with P/S activity: ${ciks.length}; price candidates: ${candidates.length}`);

  const tickers = [];
  let priceFails = 0;
  const pricesDir = path.join(OUT_DIR, 'prices');
  for (const f of fs.readdirSync(pricesDir)) fs.unlinkSync(path.join(pricesDir, f));
  await pool(candidates, 6, async cik => {
    const co = listed.get(cik);
    let p;
    try { p = await loadPrices(co.ticker); } catch { priceFails++; return; }
    if (!p) { priceFails++; return; }
    const b = p.bars, last = b.at(-1), prev = b.at(-2);
    const recent = b.slice(-30);
    const av30 = Math.round(recent.reduce((s, x) => s + x[5], 0) / recent.length);
    if (last[5] < MIN_VOLUME && av30 < MIN_VOLUME) return;
    tickers.push({
      s: co.ticker, n: p.name || co.name, cik, ex: co.exchange,
      px: last[4], ch: +((last[4] / prev[4] - 1) * 100).toFixed(2), vol: last[5], av30, asOf: last[0],
    });
    fs.writeFileSync(path.join(pricesDir, `${co.ticker}.json`), JSON.stringify(b));
  });
  log(`Liquid tickers (≥${MIN_VOLUME.toLocaleString()} shares): ${tickers.length} (${priceFails} price lookups failed)`);
  if (!tickers.length) throw new Error('No tickers produced — refusing to publish an empty dashboard');

  const keep = new Map(tickers.map(t => [t.cik, t.s]));
  const tx = db.tx.filter(t => keep.has(t.cik))
    .map(({ cik, ...t }) => ({ s: keep.get(cik), ...t }))
    .sort((a, b) => b.d.localeCompare(a.d) || b.v - a.v);
  tickers.sort((a, b) => a.s.localeCompare(b.s));

  const asOf = tickers.map(t => t.asOf).sort().at(-1);
  const out = { generatedAt: new Date().toISOString(), priceAsOf: asOf, minVolume: MIN_VOLUME, windowDays: WINDOW_DAYS, tickers, tx };
  fs.writeFileSync(path.join(OUT_DIR, 'dashboard.json'), JSON.stringify(out));
  log(`dashboard.json: ${tickers.length} tickers, ${tx.length} actions — done in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
}

main().catch(e => { console.error(e); process.exit(1); });
